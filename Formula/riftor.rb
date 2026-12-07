# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.2.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.2.0/riftor-darwin-arm64.tar.gz"
      sha256 "f069093bb871100cd1dc95600d420e07ce3ff5257661097f3d52f4941b95365b"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.2.0/riftor-darwin-x64.tar.gz"
      sha256 "aab55af7665155b77d42103a1dde1b7d21f0f0dd9e7c99c96a442ab4aad48945"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.2.0/riftor-linux-arm64.tar.gz"
      sha256 "7aae5e9b2aae48bff22c8e401b2fde07f9454654077ac7da336eeeb10a55fb3c"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.2.0/riftor-linux-x64.tar.gz"
      sha256 "cf130af47305ec8e6dadfecdabe21b7e71ccda970b8f43322392406fcfa1c4fc"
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
