# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.6.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.6.0/riftor-darwin-arm64.tar.gz"
      sha256 "0e9585ec990d5218e70bd267e29ff1df8edb17304fcde3b492653f18430b10f7"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.6.0/riftor-darwin-x64.tar.gz"
      sha256 "7a81d71493c01b6b1751347de4a0047f11b15ffd06943fc81695e0cc9f7bd76a"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.6.0/riftor-linux-arm64.tar.gz"
      sha256 "5d0f03519795223bc90b97410810e638d19042fcef7580777ea52358d70ca9dd"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.6.0/riftor-linux-x64.tar.gz"
      sha256 "f076bf7a656d74950ab099b1da48322292e2ed7504b15c2e0cb5714cbc16fb5c"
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
