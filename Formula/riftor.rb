# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.12.0/riftor-darwin-arm64.tar.gz"
      sha256 "fe8a058ce2f56cff32185c1eb14a17ef5a60d3a5a956a4f48517055c866fcfab"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.12.0/riftor-darwin-x64.tar.gz"
      sha256 "e4519f2586e14be81fb40cc11bc1b2a0dcdcedaade14d3f4c056da10af9313de"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.12.0/riftor-linux-arm64.tar.gz"
      sha256 "4a7b31dacbe37e527fb369417f1bcbee8539b7a7807bd04760565bfdec419432"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.12.0/riftor-linux-x64.tar.gz"
      sha256 "9977c4b20d5efba4ac495efccc7ad9ca77326db26d46c4fc111ad5b5ade2a33b"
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
