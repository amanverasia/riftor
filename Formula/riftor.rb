# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  version "1.7.2"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.2/riftor-darwin-arm64.tar.gz"
      sha256 "d3da3d15071f112d0a9b3efe7f9eb161a8fd08c69976fba4ad71bf87fdd84936"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.2/riftor-darwin-x64.tar.gz"
      sha256 "9228c7e9a3701b91d722ebe6b243f561e90fc39345f7b9890fd205c52779062d"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.2/riftor-linux-arm64.tar.gz"
      sha256 "da10999bbbf8c12e60ce519726be5e8777188807820cd7f470b63b023c649ced"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.7.2/riftor-linux-x64.tar.gz"
      sha256 "5497a8ea9ab7eec2fd219be940f4376fa48bb2df81a6119ac482fcaf289e8322"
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
