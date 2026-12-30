#!/usr/bin/env bash
# Checks SHA256SUMS.txt and pins its digests in the Action and the Homebrew formula. It runs from the
# checkout, never from a built binary, so a release cannot vouch for itself.
set -euo pipefail
export LC_ALL=C

archives="x86_64-unknown-linux-musl.tar.gz
aarch64-unknown-linux-musl.tar.gz
aarch64-apple-darwin.tar.gz
x86_64-apple-darwin.tar.gz
x86_64-pc-windows-msvc.zip"
version_re='v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?'

fail() {
  echo "pin-release: $*" >&2
  exit 1
}

sums="" version="" action="" template="" formula="" check=false
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--check" ]; then
    check=true
    shift
    continue
  fi
  case "$1" in
    --checksums | --version | --action | --homebrew-template | --homebrew-out) ;;
    *) fail "unknown argument: $1" ;;
  esac
  case "${2:-}" in '' | -*) fail "missing value for $1" ;; esac
  case "$1" in
    --checksums) sums="$2" ;;
    --version) version="$2" ;;
    --action) action="$2" ;;
    --homebrew-template) template="$2" ;;
    --homebrew-out) formula="$2" ;;
  esac
  shift 2
done
[ -n "$sums" ] || fail "missing --checksums <SHA256SUMS.txt>"
[ -n "$action$formula" ] || fail "nothing to pin: pass --action or --homebrew-out"
if [ -n "$template" ] && [ -z "$formula" ] || [ -z "$template" ] && [ -n "$formula" ]; then
  fail "--homebrew-template and --homebrew-out go together"
fi
[ -s "$sums" ] || fail "$sums is missing or empty"

line_re="^([a-f0-9]{64}) [ *]centinela-(${version_re})-($(echo "$archives" | tr '\n' '|' | sed 's/|$//; s/\./\\./g'))\$"
pins=""
while IFS= read -r line || [ -n "$line" ]; do
  [[ "$line" =~ $line_re ]] || fail "unexpected line in $sums: \"$line\""
  digest="${BASH_REMATCH[1]}" found="${BASH_REMATCH[2]}" archive="${BASH_REMATCH[4]}"
  [ "$found" = "${version:=$found}" ] || fail "expected version $version, found $found"
  case "$pins" in *" $archive"$'\n'*) fail "duplicate entry for $archive" ;; esac
  pins+="$digest $archive"$'\n'
done < "$sums"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [ -n "$action" ]; then cp "$action" "$work/action"; fi
if [ -n "$formula" ]; then sed "s/__VERSION__/${version#v}/g" "$template" > "$work/formula"; fi

# Replaces the value of one pinned variable, which must be there.
pin() {
  local line="^( *$1: +)[^ #]+( # pin:$2)\$"
  grep -Eq "$line" "$work/action" || fail "$action has no \"$1: ... # pin:$2\" line"
  sed -E "s/$line/\\1$3\\2/" "$work/action" > "$work/next"
  mv "$work/next" "$work/action"
}

if [ -n "$action" ]; then pin CENTINELA_RELEASE_VERSION release-version "$version"; fi
for archive in $archives; do
  digest="$(printf '%s' "$pins" | awk -v archive="$archive" '$2 == archive { print $1 }')"
  [ -n "$digest" ] || fail "no digest for $archive in $sums"
  target="${archive%.tar.gz}" target="${target%.zip}"
  key="SHA256_$(echo "$target" | tr 'a-z-' 'A-Z_')"
  if [ -n "$action" ]; then pin "CENTINELA_$key" "sha256:$target" "$digest"; fi
  # Homebrew has no Windows build.
  if [ -n "$formula" ] && [ "$target" != "x86_64-pc-windows-msvc" ]; then
    grep -q "__${key}__" "$work/formula" || fail "$template has no __${key}__"
    sed "s/__${key}__/$digest/g" "$work/formula" > "$work/next"
    mv "$work/next" "$work/formula"
  fi
done
if [ -n "$formula" ] && grep -E '__[A-Z0-9_]+__' "$work/formula" >&2; then
  fail "$template has placeholders without a value"
fi

publish() {
  if [ "$check" = false ]; then
    cat "$1" > "$2"
  elif ! cmp -s "$1" "$2"; then
    fail "$2 does not match $sums"
  fi
}
if [ -n "$action" ]; then publish "$work/action" "$action"; fi
if [ -n "$formula" ]; then publish "$work/formula" "$formula"; fi
echo "Verified the release archives of $version."
