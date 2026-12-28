#!/bin/bash
set -euo pipefail
# Build beside the official CLI so worker URLs, native modules and first-party assets resolve identically.
here="$(cd "$(dirname "$0")" && pwd)"
revision=83d6ef829e74471eef2ab0adfac9fad361c71967
checksum=0b61e0856cdf54f564f7674a1f4e975ba6d303c93121d4f5b79f851633c05b95
prefix="${PREFIX:-$HOME/.local}"
node="$(command -v node)"
mkdir -p "$prefix/share/t3-mcode" "$prefix/bin"
root="$(mktemp -d "$prefix/share/t3-mcode/$revision.XXXXXXXX")"
cd "$root"
if [[ -n "${MCODE_SOURCE_ARCHIVE:-}" ]]; then
  cp "$MCODE_SOURCE_ARCHIVE" source.tar.gz
else
  curl --fail --location --retry 3 "https://codeload.github.com/MiniMax-AI/minimax-code/tar.gz/$revision" -o source.tar.gz
fi
echo "$checksum  source.tar.gz" | shasum -a 256 -c -
tar -xzf source.tar.gz --strip-components=1
rm source.tar.gz
pnpm install --frozen-lockfile
"$here/build.sh" "$root"
# Pin Node too. The desktop's PATH may select a different native sqlite ABI.
cat > "$root/launch" <<LAUNCH
#!/bin/sh
if [ "\${1:-}" = --version ]; then echo "t3-mcode 4 ($revision)"; exit 0; fi
case "\${1:-}" in
  login|provider) exec "$node" "$root/dist/cli.js" "\$@" ;;
esac
exec "$node" "$root/dist/t3-mcode.js" "\$@"
LAUNCH
chmod +x "$root/launch"
ln -sfn "$root/launch" "$prefix/bin/t3-mcode"
echo "Installed $prefix/bin/t3-mcode"
