# typed: false
# frozen_string_literal: true

class Riftor < Formula
  desc "Multi-machine red-team agent harness and mission control"
  homepage "https://github.com/amanverasia/riftor"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.14.0/riftor-darwin-arm64.tar.gz"
      sha256 "8204b811e847d9a27e3afc86ed7caa40a3136f7538bf3ae75443d1840a3cc44b"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.14.0/riftor-darwin-x64.tar.gz"
      sha256 "3baf1bf54fd17b2b69483a58929a9d8763b926eb745d465402c20ee506abef14"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/amanverasia/riftor/releases/download/v1.14.0/riftor-linux-arm64.tar.gz"
      sha256 "dafd8d6979cba9f38d7fc91f2e7698109566f3342d75d410c62d8401a18bf8c4"
    end

    on_intel do
      url "https://github.com/amanverasia/riftor/releases/download/v1.14.0/riftor-linux-x64.tar.gz"
      sha256 "ad6a8589dc2717c20e98bdd2f619bf0e1175fb17da422b3bcc4722d667c13657"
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
