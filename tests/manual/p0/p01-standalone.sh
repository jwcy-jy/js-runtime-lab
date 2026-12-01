# Resolve everything from this script's own location: no absolute path is baked in.
# Set NODE_BIN to pin a specific node build; the default is whatever `node` resolves to.
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
NODE_BIN="${NODE_BIN:-node}"
SAMPLE="$ROOT/samples/authorized/perm-probe-standalone.mjs"

echo "=== P0-1a 无 Permission Model（对照）==="
"$NODE_BIN" "$SAMPLE" 2>&1 | head -3
echo "=== P0-1b 有 Permission Model ==="
"$NODE_BIN" --permission --allow-fs-read="$ROOT" "$SAMPLE" 2>&1 | head -3
echo "=== 单测 ==="
cd "$ROOT" && "$NODE_BIN" --test tests/unit/*.test.mjs 2>&1 | tail -12
