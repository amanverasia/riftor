# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.5.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.5.0/riftor-darwin-arm64.tar.gz"
      sha256 "636cef6e92505ff2bf77b5580c1d30823e2b4b79a37d13fd0ee015dc39cf8297"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.5.0/riftor-darwin-x64.tar.gz"
      sha256 "ad0fc12bf126dfdbe3f14742d865121382aab21fd49b2453b13bd8b1f27e0b94"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.5.0/riftor-linux-arm64.tar.gz"
      sha256 "4eb1722e097eda28293280478c8466186e6e558aaa459afccc391d5bfedf7ee2"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.5.0/riftor-linux-x64.tar.gz"
      sha256 "416f584884b22fd498980677389f4fa4765b1662198dfd079f475913e94b23c4"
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
