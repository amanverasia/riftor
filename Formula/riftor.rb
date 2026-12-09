# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.11.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.11.0/riftor-darwin-arm64.tar.gz"
      sha256 "a14648df48a12bec61227aab62fa310e9d07ad535c0060755979ca32dc946f7a"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.11.0/riftor-darwin-x64.tar.gz"
      sha256 "f56f7e8a1b6389a8dbe5e690270b66ce67f0d5d0e33678e6a605de79da2e6e95"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.11.0/riftor-linux-arm64.tar.gz"
      sha256 "85c4eab6301f8a42a740e02dfb5b43cd332a497f5d465a0dee021f28bcdb63cd"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.11.0/riftor-linux-x64.tar.gz"
      sha256 "dc3be18594a0792007590ac03d02d49c4034a8da5dec053702852692e9706c01"
    end
  end

  def install
    libexec.install "riftor", "riftor-extension.mjs", "web-dist"
    chmod 0755, libexec/"riftor"
    bin.write_env_script libexec/"riftor",
      RIFTOR_EXTENSION_PATH: libexec/"riftor-extension.mjs",
      RIFTOR_WEB_DIST:       libexec/"web-dist"
  end

  test do
    output = shell_output("#{bin}/riftor --help")
    assert_match "Usage:", output
  end
end
