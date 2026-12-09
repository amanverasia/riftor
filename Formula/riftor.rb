# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.9.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.9.0/riftor-darwin-arm64.tar.gz"
      sha256 "0fd32f0d191db99de7c0288cf0a6d92f299c93c8f23d223a12cb39969f013842"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.9.0/riftor-darwin-x64.tar.gz"
      sha256 "673d851fc19e155db6f7ab9819c6297370bc79187280a8d725bcc931635858ba"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.9.0/riftor-linux-arm64.tar.gz"
      sha256 "2126434d059c950189581667c17086e436a3eaf150ed66f779dc83d9490fcc9b"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.9.0/riftor-linux-x64.tar.gz"
      sha256 "6622717858f5c44165e9c08aa2f5f90cac53c57e390c7379598635012c4226e6"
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
