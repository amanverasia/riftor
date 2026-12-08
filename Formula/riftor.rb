# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.7.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.0/riftor-darwin-arm64.tar.gz"
      sha256 "01fa3c84b544892910d330154322c7a934cc7aa31bf7aef95065046f3549f69d"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.0/riftor-darwin-x64.tar.gz"
      sha256 "8161ea380a8c9719b000d9f3c7a3349a04120bcd2e45e93234fab9f2884dce35"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.0/riftor-linux-arm64.tar.gz"
      sha256 "cece97a6a278eba64c470f754ffab277ba9e8c10ce194ed6036cee0debec90aa"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.0/riftor-linux-x64.tar.gz"
      sha256 "41f11af43d717696b58e014499daba57539cc60b7bd4f42d8a798d5dcdaf7c89"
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
