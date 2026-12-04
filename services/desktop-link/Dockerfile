FROM rust:1.100-bookworm@sha256:ade39a710ef85f3506cffcfec3e8a24ba090badef1dff2fb798f71d878833fea
ARG DEBIAN_SNAPSHOT=20261101T000000Z
RUN printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/%s/ bookworm main\ndeb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/%s/ bookworm-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list.d/desktop-link.list && \
    rm /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends clang lld gcc-mingw-w64-x86-64-posix unzip ca-certificates curl pkg-config && rm -rf /var/lib/apt/lists/*
RUN rustup component add rustfmt clippy && rustup target add x86_64-pc-windows-gnu aarch64-linux-android x86_64-linux-android
ARG NDK_VERSION=r28c
ARG NDK_SHA256=dfb20d396df28ca02a8c708314b814a4d961dc9074f9a161932746f815aa552f
RUN curl -fL --retry 3 "https://dl.google.com/android/repository/android-ndk-${NDK_VERSION}-linux.zip" -o /tmp/ndk.zip && echo "${NDK_SHA256}  /tmp/ndk.zip" | sha256sum -c - && unzip -q /tmp/ndk.zip -d /opt && rm /tmp/ndk.zip
ENV ANDROID_NDK_HOME=/opt/android-ndk-r28c CARGO_TARGET_DIR=/target CARGO_BUILD_JOBS=4
ENV CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc
WORKDIR /work
CMD ["cargo", "test", "--locked", "--workspace", "--all-features"]
