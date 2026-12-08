# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.4.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.4.0/riftor-darwin-arm64.tar.gz"
      sha256 "4427e6f97cd0ed9b1a24f38aa014b54dd5e851a7a170d38b12c43e8a8bf7ad1e"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.4.0/riftor-darwin-x64.tar.gz"
      sha256 "0043ba7b5a7d8cd5a72bef3d2e152722ca22b6269024a51532ff1d7e977f3fa9"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.4.0/riftor-linux-arm64.tar.gz"
      sha256 "a1f3063886554c3cd83a10e67323d5845e857f15a8881c83e9f2b43dda128bb8"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.4.0/riftor-linux-x64.tar.gz"
      sha256 "0fd5be5f07e491599cc5b171a315711a6f8538707fdd705c8e1583a718421e62"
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
