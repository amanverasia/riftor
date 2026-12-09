# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.10.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.10.0/riftor-darwin-arm64.tar.gz"
      sha256 "bb152a37cf739678892747a62580c0cf79b4590c96b20279a68dcc27b9926310"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.10.0/riftor-darwin-x64.tar.gz"
      sha256 "0612ccd77c485f2d5b78afe8e3999404341b08c1147f9389ac567070edcb10a8"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.10.0/riftor-linux-arm64.tar.gz"
      sha256 "758c20926785c1cf7ce7fe8a0bd79c64286983cc456e8e9137299c99c833f0e6"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.10.0/riftor-linux-x64.tar.gz"
      sha256 "2e6221c0ac6f84010834a730e7621bcd9e3003c81b8bb8a50d157dbe74b24ad7"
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
