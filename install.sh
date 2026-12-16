#!/bin/bash
# Reflex Installer - local install, preserves the repo layout the CLI expects.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${REFLEX_INSTALL_DIR:-$HOME/.reflex/app}"
BIN_DIR="${REFLEX_BIN_DIR:-$HOME/.local/bin}"

if ! command -v bun >/dev/null 2>&1; then
  echo "Bun is required: install from https://bun.sh" >&2
  exit 1
fi

for required in cli/index.ts skills/reflex-core/scripts/llm-client.ts skills/reflex-introspect/scripts/introspect.ts; do
  if [ ! -f "$SCRIPT_DIR/$required" ]; then
    echo "Missing $required in $SCRIPT_DIR; run install.sh from a Reflex checkout." >&2
    exit 1
  fi
done

echo "Installing Reflex to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR" "$BIN_DIR"

# Preserve layout: cli/, skills/, github-app/ side by side, config at root.
rm -rf "$INSTALL_DIR/cli" "$INSTALL_DIR/skills" "$INSTALL_DIR/github-app"
cp -r "$SCRIPT_DIR/cli" "$INSTALL_DIR/cli"
cp -r "$SCRIPT_DIR/skills" "$INSTALL_DIR/skills"
cp -r "$SCRIPT_DIR/github-app" "$INSTALL_DIR/github-app"
cp "$SCRIPT_DIR/reflex.config.ts" "$INSTALL_DIR/reflex.config.ts"
cp "$SCRIPT_DIR/package.json" "$INSTALL_DIR/package.json"
[ -f "$SCRIPT_DIR/reflex-logo.svg" ] && cp "$SCRIPT_DIR/reflex-logo.svg" "$INSTALL_DIR/reflex-logo.svg"

chmod +x "$INSTALL_DIR/cli/index.ts" 2>/dev/null || true

cat > "$BIN_DIR/reflex" <<LAUNCHER
#!/bin/sh
exec bun "$INSTALL_DIR/cli/index.ts" "\$@"
LAUNCHER
chmod +x "$BIN_DIR/reflex"

echo "Installation complete."
echo "  Launcher: $BIN_DIR/reflex"
echo "  Try: $BIN_DIR/reflex --help"
echo "  Default LLM is local Ollama, no key needed."
