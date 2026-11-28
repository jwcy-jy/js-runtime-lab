echo "=== P0-1a 无 Permission Model（对照）==="
"C:/workbuddy_env/binaries/node/versions/22.22.2-6/node.exe" "D:/deepseek-harness/js-runtime-lab/samples/authorized/perm-probe-standalone.mjs" 2>&1 | head -3
echo "=== P0-1b 有 Permission Model ==="
"C:/workbuddy_env/binaries/node/versions/22.22.2-6/node.exe" --permission --allow-fs-read="D:/deepseek-harness/js-runtime-lab" "D:/deepseek-harness/js-runtime-lab/samples/authorized/perm-probe-standalone.mjs" 2>&1 | head -3
echo "=== 单测 ==="
cd "D:/deepseek-harness/js-runtime-lab" && "C:/workbuddy_env/binaries/node/versions/22.22.2-6/node.exe" --test tests/unit/*.test.mjs 2>&1 | tail -12