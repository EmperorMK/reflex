# LLM Configuration Guide

Reflex is local-first. With no configuration at all it uses Ollama on
your own machine. Cloud providers are opt-in, and no hosted Reflex
service is ever in the loop.

## Quick Setup

### Option 1: Ollama (local, default)

```bash
# Install Ollama, pull a model, done. No API key, no account.
ollama pull qwen2.5:3b

# Optional overrides
export REFLEX_LLM_MODEL=qwen2.5:7b
export OLLAMA_HOST=http://localhost:11434
```

### Option 2: OpenAI / OpenAI-Compatible

```bash
export REFLEX_LLM_PROVIDER=openai
export REFLEX_LLM_API_KEY=your-api-key
export REFLEX_LLM_MODEL=gpt-4o

# Or use a custom endpoint (Together, Groq, Cerebras, etc.)
export REFLEX_LLM_ENDPOINT=https://api.together.xyz/v1
export REFLEX_LLM_MODEL=meta-llama/Llama-3-70b-chat-hf
```

### Option 3: Anthropic Claude

```bash
export REFLEX_LLM_PROVIDER=anthropic
export REFLEX_LLM_API_KEY=your-api-key
export REFLEX_LLM_MODEL=claude-sonnet-4-20250514
```

## Environment Variables Reference

| Variable | Default | Description |
|----------|---------|-------------|
| `REFLEX_LLM_PROVIDER` | `ollama` | Provider: `ollama`, `openai`, `anthropic`. Explicit value wins, otherwise local Ollama. |
| `REFLEX_LLM_API_KEY` | - | API key for cloud providers. Not needed for Ollama. |
| `REFLEX_LLM_MODEL` | `qwen2.5:3b` | Model identifier |
| `REFLEX_LLM_ENDPOINT` | Provider default | Custom endpoint URL |
| `OLLAMA_HOST` | `http://localhost:11434` | Local Ollama address |
| `REFLEX_LLM_MAX_TOKENS` | `4096` | Max generation tokens |
| `REFLEX_LLM_TEMPERATURE` | `0.2` | Generation temperature (low for code) |

## Testing Configuration

```bash
# Check current config
bun skills/reflex-evolve/lib/llm-client.ts --config

# Test connection
bun skills/reflex-evolve/lib/llm-client.ts --test

# Send a prompt
bun skills/reflex-evolve/lib/llm-client.ts --prompt "Write a TypeScript hello world"
```

## Provider Comparison

| Provider | Speed | Cost | Code Quality | Privacy |
|----------|-------|------|--------------|---------|
| **Ollama (local)** | Depends on hardware | Free | Good | Local |
| **GPT-4o** | Fast | $$ | Excellent | Cloud |
| **Claude Sonnet** | Fast | $$ | Excellent | Cloud |
| **Together/Groq** | Very fast | $ | Good | Cloud |

## Recommended Models by Task

| Task | Recommended Model | Why |
|------|-------------------|-----|
| **Type safety fixes** | Claude Sonnet | Best at understanding TypeScript nuances |
| **Test generation** | GPT-4o | Fast, good at boilerplate |
| **Complexity reduction** | Claude Sonnet | Better at refactoring logic |
| **Dependency updates** | GPT-4o | Good at API migrations |
| **Quick iterations** | Ollama qwen2.5:7b | Free, runs locally |

## Cost Estimation

Assuming 1000 fix attempts per month, ~500 tokens each:

| Provider | Monthly Cost |
|----------|--------------|
| Ollama | Free |
| GPT-4o | ~$5 |
| Claude Sonnet | ~$4 |
| Together (Llama-3-70B) | ~$1 |
| Groq (Llama-3-70B) | Free tier |
