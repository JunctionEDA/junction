#!/bin/sh
# Copies the shared libraries Junction needs from the build machine into
# <pkgroot>/usr/lib/junction-fallback, so the tarball also runs on distributions
# that no longer ship those versions (Ubuntu 26.04 has OpenCASCADE 7.9, ICU 76,
# libgit2 1.9, ...).  The launcher only uses a fallback library when the system
# has no library with that soname, so system libraries still win where they exist.
#
# Usage: bundle-fallback-libs.sh <pkgroot> <file listing the libraries' paths>
#
# Libraries that must always come from the user's system (C runtime, GPU drivers,
# display server, GTK and its stack, WebKit) are never bundled: mixing those with
# the system's copies breaks drivers and themes.
set -eu

pkgroot=$1
libs=$2
dest="$pkgroot/usr/lib/junction-fallback"
mkdir -p "$dest"

# Basename patterns (shell globs) of libraries that stay with the system.
system_libs='
ld-linux* libc.so* libm.so* libdl.so* libpthread.so* librt.so* libresolv.so* libutil.so*
libanl.so* libnsl.so* libBrokenLocale.so* libstdc++.so* libgcc_s.so*
libGL.so* libGLX* libGLU.so* libGLdispatch* libOpenGL* libEGL* libGLES* libgbm* libdrm* libvulkan*
libglvnd* libepoxy*
libX* libxcb* libICE* libSM* libxkbcommon* libwayland* libxshmfence*
libgtk-* libgdk-* libgdk_pixbuf* libatk* libatspi* libgio-* libglib-* libgobject-* libgmodule-*
libgthread-* libpango* libcairo* libharfbuzz* libfontconfig* libfreetype* libfribidi* libthai*
libdatrie* libgraphite2* libpixman* libepoxy*
libwebkit* libjavascriptcore* libsoup* libgst* libsecret* libnotify* libenchant* libmanette*
libdbus* libsystemd* libudev* libgudev* libevdev* libselinux* libmount* libblkid* libcap.so*
libseccomp* libffi*
libssl.so* libcrypto.so* libgnutls* libnettle* libhogweed* libgmp* libp11-kit* libtasn1*
libidn2* libunistring* libgcrypt* libgpg-error* libgssapi* libkrb5* libk5crypto* libcom_err*
libkeyutils* libsasl2* libldap* liblber* libnss3* libnssutil3* libsmime3* libnspr4* libplc4* libplds4*
libasound* libpulse*
'

is_system() {
    for pattern in $system_libs; do
        # shellcheck disable=SC2254
        case "$1" in $pattern) return 0 ;; esac
    done
    return 1
}

count=0

while read -r lib; do
    [ -n "$lib" ] || continue
    name=$(basename "$lib")
    is_system "$name" && continue
    # ldd prints the soname path; copy the file it points to under that name.
    cp -L "$lib" "$dest/$name"
    count=$((count + 1))
done < "$libs"

echo "Bundled $count fallback libraries in $dest"
