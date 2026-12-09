# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.8.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.8.0/riftor-darwin-arm64.tar.gz"
      sha256 "e6089bb4d48711b901bf712b8a9441ad842659d94eea950dc92230e6ec7f346c"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.8.0/riftor-darwin-x64.tar.gz"
      sha256 "285817d3b39bd6a78d1158700fa13af8a9b720a88e79628a4ae72f424dc3baad"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.8.0/riftor-linux-arm64.tar.gz"
      sha256 "c959a942c16521f6accc24169dc9456a865aa3a3832a65eec99283683a5674df"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.8.0/riftor-linux-x64.tar.gz"
      sha256 "cf59e2554229fa76363e1a5b63dfd0a2ef33ee24a0c88914a09da19bd23fcd2e"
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
