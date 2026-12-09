# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.7.1"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.1/riftor-darwin-arm64.tar.gz"
      sha256 "c47e525b0b5f73adc51bfb315e7ce0520b07d464c468894972b65e17f3a4f8e9"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.1/riftor-darwin-x64.tar.gz"
      sha256 "3f95b9cc69ff535b28a2a3a45fe4877d5f9e8bc56bf47b223d6512b06519333a"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.1/riftor-linux-arm64.tar.gz"
      sha256 "45101337d12612f7ab8326adcb2eb572080e66d90482f75a5ab1fa15309dd8ae"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.1/riftor-linux-x64.tar.gz"
      sha256 "2be261228f026995255ec6ea1a2447959b41e1edc7268d05ad2f7c1da39b691b"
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
