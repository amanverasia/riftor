# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.3.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.3.0/riftor-darwin-arm64.tar.gz"
      sha256 "9fac0b008c158598512f700f563d7244255b806ca03dd01efddcaca721be1026"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.3.0/riftor-darwin-x64.tar.gz"
      sha256 "24d8ba7d0957480928f7b38966a9c5bfdc05813fa5343973efcc2343f13a8d36"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.3.0/riftor-linux-arm64.tar.gz"
      sha256 "733192e74b8e86725a203bd1cb9acf484aeb00631c6d7792f90271404df622a3"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.3.0/riftor-linux-x64.tar.gz"
      sha256 "8c6171111251104ea447dbca087d7473f6cd501838f3002678ac8e20575ed8a0"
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
