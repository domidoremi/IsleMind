#!/bin/sh
set -eu
task_ndk="${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to NDK 28.2.13676358}"
test "$(sed -n 's/^Pkg.Revision = //p' "$task_ndk/source.properties")" = '28.2.13676358'
export ANDROID_NDK_HOME="$task_ndk"
export PATH="$task_ndk/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=aarch64-linux-android28-clang
export CC_aarch64_linux_android=aarch64-linux-android28-clang
export AR_aarch64_linux_android=llvm-ar
export RANLIB_aarch64_linux_android=llvm-ranlib
export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER=x86_64-linux-android28-clang
export CC_x86_64_linux_android=x86_64-linux-android28-clang
export AR_x86_64_linux_android=llvm-ar
export RANLIB_x86_64_linux_android=llvm-ranlib
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS='-C link-arg=-Wl,-z,max-page-size=16384'
export CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS='-C link-arg=-Wl,-z,max-page-size=16384'
cargo build --locked -p desktop-link-android --release --target aarch64-linux-android --target x86_64-linux-android
for task_target in aarch64-linux-android x86_64-linux-android; do
  task_lib="${CARGO_TARGET_DIR:-target}/$task_target/release/libdesktop_link_android.so"
  test -s "$task_lib"
  task_headers="$(llvm-readelf --program-headers --wide "$task_lib")"
  printf '%s\n' "$task_headers"
  printf '%s\n' "$task_headers" | awk '
    $1 == "LOAD" {
      count++
      if ($NF !~ /^0x0*4000$/) bad = 1
    }
    END { if (count == 0 || bad) exit 1 }
  '
done
