#!/bin/sh
set -eu

fail() {
    printf 'vrel: %s\n' "$*" >&2
    exit 1
}

fetch() {
    curl --disable --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$@"
}

main() {
    case "$(uname -s)/$(uname -m)" in
        Darwin/arm64) platform=darwin-arm64 ;;
        Darwin/x86_64)
            if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
                platform=darwin-arm64
            else
                platform=darwin-x64
            fi
            ;;
        Linux/aarch64|Linux/arm64) platform=linux-arm64 ;;
        Linux/x86_64) platform=linux-x64 ;;
        *) fail "Unsupported platform. See https://github.com/btsouth/vrel/releases." ;;
    esac

    if [ "$(uname -s)" = Linux ]; then
        # The Linux binary is linked against glibc and uses symbols up to 2.35.
        libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
        case "$libc" in
            "glibc "[0-9]*.[0-9]*) ;;
            *) fail "The Linux binary needs glibc 2.35 or newer, which this system does not have (Alpine and other musl systems). With Node.js 24 or newer, run: npx vreldev" ;;
        esac
        libc=${libc#glibc }
        libc_major=${libc%%.*}
        libc_minor=${libc#*.}
        libc_minor=${libc_minor%%.*}
        case "$libc_major$libc_minor" in
            *[!0-9]*) fail "Could not read the glibc version ($libc)." ;;
        esac
        if [ "$libc_major" -lt 2 ] || { [ "$libc_major" -eq 2 ] && [ "$libc_minor" -lt 35 ]; }; then
            fail "The Linux binary needs glibc 2.35 or newer and this system has $libc. With Node.js 24 or newer, run: npx vreldev"
        fi
    fi

    for tool in curl awk tar mktemp; do
        command -v "$tool" >/dev/null 2>&1 || fail "$tool is required."
    done
    if command -v sha256sum >/dev/null 2>&1; then
        set -- sha256sum
    elif command -v shasum >/dev/null 2>&1; then
        set -- shasum -a 256
    else
        fail "Install sha256sum or shasum to verify the download."
    fi

    base=https://github.com/btsouth/vrel/releases
    latest=$(fetch -o /dev/null -w '%{url_effective}' "$base/latest") ||
        fail "Could not find the latest GitHub Release."
    tag=${latest#"$base/tag/"}
    case "$tag" in
        *[!a-zA-Z0-9._-]*) fail "Unexpected release URL." ;;
        v[0-9]*) ;;
        *) fail "Unexpected release tag." ;;
    esac
    release=$base/download/$tag
    archive=vrel-$platform.tar.gz

    umask 077
    downloads=$(mktemp -d "${TMPDIR:-/tmp}/vrel-download.XXXXXXXX")
    staging=
    trap 'rm -rf -- "$downloads"; if [ -n "$staging" ]; then rm -rf -- "$staging"; fi' EXIT
    trap 'exit 1' HUP INT TERM

    fetch -o "$downloads/SHA256SUMS.txt" "$release/SHA256SUMS.txt" ||
        fail "Could not download the checksum manifest."
    fetch -o "$downloads/$archive" "$release/$archive" ||
        fail "Could not download $archive from $tag."
    expected=$(awk -v name="$archive" '
        $2 == name && length($1) == 64 && $1 ~ /^[0-9a-fA-F]+$/ {
            count++
            hash = tolower($1)
        }
        END { if (count == 1) print hash; else exit 1 }
    ' "$downloads/SHA256SUMS.txt") || fail "Missing or ambiguous checksum for $archive."
    digest=$("$@" < "$downloads/$archive") || fail "Could not compute the archive checksum."
    [ "${digest%% *}" = "$expected" ] || fail "Checksum mismatch for $archive."

    entries=$(tar -tzf "$downloads/$archive") || fail "Could not read the release archive."
    icu_file=$(printf '%s\n' "$entries" | awk '
        /^vrel$/ { binary++; next }
        /^LICENSE$/ { license++; next }
        /^THIRD_PARTY_NOTICES\.txt$/ { notices++; next }
        /^icudt[0-9]+[bl]\.dat$/ { icu++; data = $0; next }
        { unexpected++ }
        END {
            if (binary == 1 && license <= 1 && notices <= 1 && icu <= 1 && unexpected == 0) print data
            else exit 1
        }
    ') || fail "Unexpected release archive contents."

    destination=${VREL_INSTALL_DIR:-"${HOME:?HOME is unset}/.local/bin"}
    case "$destination" in
        /*) ;;
        *) fail "VREL_INSTALL_DIR must be an absolute path." ;;
    esac
    mkdir -p "$destination"
    [ ! -d "$destination/vrel" ] || fail "$destination/vrel is a directory."
    staging=$(mktemp -d "$destination/.vrel-install.XXXXXXXX")
    tar -xOzf "$downloads/$archive" vrel > "$staging/vrel"
    chmod 755 "$staging/vrel"

    if [ -n "$icu_file" ]; then
        [ ! -d "$destination/$icu_file" ] || fail "$destination/$icu_file is a directory."
        tar -xOzf "$downloads/$archive" "$icu_file" > "$staging/$icu_file"
        chmod 644 "$staging/$icu_file"
        mv -f "$staging/$icu_file" "$destination/$icu_file"
    fi
    mv -f "$staging/vrel" "$destination/vrel"

    printf 'Installed vrel %s to %s/vrel\n' "$tag" "$destination"
    case ":${PATH:-}:" in
        *":$destination:"*) printf 'Run: vrel demo\n' ;;
        *) printf 'Add %s to PATH, or run: "%s/vrel" demo\n' "$destination" "$destination" ;;
    esac
}

main
