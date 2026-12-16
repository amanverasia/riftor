# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.1/riftor-darwin-arm64.tar.gz"
      sha256 "0acff32f8b034ceabcc4f3e067ce0c268473df6ed00accc748559cc59fdb2654"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.1/riftor-darwin-x64.tar.gz"
      sha256 "90cee8f8c41024992e10e04e3feebc0ac50adeedd23eb1da1831a16cc2507f7d"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.1/riftor-linux-arm64.tar.gz"
      sha256 "78d44ad66afc8058f9d61da9d6d5b6a4c632ade2bdbbb3d7cfe2dd75f0d745c6"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.1/riftor-linux-x64.tar.gz"
      sha256 "0e06e2d78300df923b1654f852b45cbf2ad875d3023151159240ccbe98899f13"
    end
  end

  def install
    libexec.install "riftor", "riftor-extension.mjs", "web-dist"
    bin.install_symlink libexec/"riftor"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/riftor --version")
  end
end
