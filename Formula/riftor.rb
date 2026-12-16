# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.0/riftor-darwin-arm64.tar.gz"
      sha256 "6b8c021265dbbf6ad04ae991add35102b0ba487228c90b11316908d512941dd5"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.0/riftor-darwin-x64.tar.gz"
      sha256 "c9b49a6e05db27367529c17d3610e1564d1fadd83d3b8370acf1569176985e1b"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.0/riftor-linux-arm64.tar.gz"
      sha256 "fc0bf37c9968deb0cca96bfe9946ab39bfecfca24c323d1b49dc53f4cb01f769"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.13.0/riftor-linux-x64.tar.gz"
      sha256 "4ef2fb8c779227becac90e7eb73eed1b01cc42fad4e781be92e93cd9bd9c1f33"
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
