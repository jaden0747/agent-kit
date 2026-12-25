#!/bin/sh
set -e

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NVM_VERSION="v0.42.0"
NVM_INSTALL_URL="https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh"
NVM_INSTALL_SHA256="0c41bdc6d7fb9aa87d07a6e2dbac8584bc0ef76d59a2bfab625a83fe36917b80"

ENSURE_NPM_ONLY=0
RUN_DOCTOR=1
BIN_DIR_FILE=""
SETUP_INSTALLED_NVM=0

usage() {
  cat <<'EOF'
Usage:
  ./setup.sh [kit args...]              Ensure nvm and npm are installed (if npm is missing), run kit.mjs install, and run doctor
  ./setup.sh --no-doctor [kit args...]  Skip running kit.mjs doctor after install
  ./setup.sh --no-herdr [kit args...]   Skip installing Herdr TUI and its integrations
  ./setup.sh --ensure-npm               Only ensure nvm and npm are installed if npm is missing
  ./setup.sh --write-bin-dir <path>     Write the directory containing npm to <path>
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --ensure-npm)
      ENSURE_NPM_ONLY=1
      shift
      ;;
    --no-doctor)
      RUN_DOCTOR=0
      shift
      ;;
    --write-bin-dir)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --write-bin-dir requires a file path." >&2
        exit 1
      fi
      BIN_DIR_FILE="$2"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    *)
      break
      ;;
  esac
done

if [ "$ENSURE_NPM_ONLY" -eq 1 ] && [ "$#" -gt 0 ]; then
  echo "Error: unexpected arguments with --ensure-npm: $*" >&2
  exit 1
fi

if [ "$#" -gt 0 ]; then
  case "$1" in
    -*)
      for arg in "$@"; do
        case "$arg" in
          --no-pi-update|--no-herdr|--offline) ;;
          *)
            echo "Error: unknown option: $arg" >&2
            usage >&2
            exit 1
            ;;
        esac
      done
      ;;
    install|update|capture|doctor) ;;
    *)
      echo "Error: unknown command: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
fi

resolve_nvm_dir() {
  if [ -n "${NVM_DIR:-}" ]; then
    printf '%s\n' "$NVM_DIR"
  elif [ -n "${XDG_CONFIG_HOME:-}" ]; then
    if [ -s "$XDG_CONFIG_HOME/nvm/nvm.sh" ]; then
      printf '%s\n' "$XDG_CONFIG_HOME/nvm"
    elif [ -s "$HOME/.nvm/nvm.sh" ]; then
      printf '%s\n' "$HOME/.nvm"
    else
      printf '%s\n' "$XDG_CONFIG_HOME/nvm"
    fi
  else
    printf '%s\n' "$HOME/.nvm"
  fi
}

ensure_shell_profile() {
  if [ "${PROFILE:-}" = "/dev/null" ] || [ -n "${PROFILE:-}" ]; then
    return 0
  fi

  zdot="${ZDOTDIR:-$HOME}"
  case "${SHELL:-}" in
    *zsh*)
      if [ ! -f "$zdot/.zshrc" ] && [ ! -f "$zdot/.zprofile" ]; then
        mkdir -p "$zdot"
        : >> "$zdot/.zshrc"
      fi
      ;;
    *bash*)
      if [ ! -f "$HOME/.bashrc" ] && [ ! -f "$HOME/.bash_profile" ] && [ ! -f "$HOME/.bash_login" ]; then
        : >> "$HOME/.bashrc"
      fi
      ;;
    *)
      if [ ! -f "$HOME/.profile" ] && [ ! -f "$HOME/.bashrc" ] && [ ! -f "$HOME/.bash_profile" ] && [ ! -f "$HOME/.bash_login" ] && [ ! -f "$zdot/.zprofile" ] && [ ! -f "$zdot/.zshrc" ]; then
        : >> "$HOME/.profile"
      fi
      ;;
  esac
}

load_nvm() {
  NVM_DIR=$(resolve_nvm_dir)
  export NVM_DIR
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    return 1
  fi
  set +e
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh"
  nvm_status=$?
  set -e
  return "$nvm_status"
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    out=$(sha256sum "$1") || return 1
    printf '%s\n' "${out%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    out=$(shasum -a 256 "$1") || return 1
    printf '%s\n' "${out%% *}"
  elif command -v openssl >/dev/null 2>&1; then
    out=$(openssl dgst -sha256 "$1") || return 1
    printf '%s\n' "${out##* }"
  else
    echo "Error: sha256sum, shasum, or openssl is required to verify the nvm installer checksum." >&2
    return 1
  fi
}

install_nvm() {
  if ! command -v bash >/dev/null 2>&1; then
    echo "Error: bash is required to install nvm." >&2
    exit 1
  fi

  NVM_DIR=$(resolve_nvm_dir)
  export NVM_DIR
  if [ -n "$NVM_DIR" ] && [ ! -d "$NVM_DIR" ]; then
    mkdir -p "$NVM_DIR"
  fi

  ensure_shell_profile

  echo "npm not found; installing nvm ${NVM_VERSION}..."
  tmp_base=${TMPDIR:-/tmp}
  tmp_base=${tmp_base%/}
  tmp_installer=$(mktemp "${tmp_base:-/tmp}/agent-kit-nvm-install.XXXXXX")
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$NVM_INSTALL_URL" -o "$tmp_installer" || { rm -f "$tmp_installer"; exit 1; }
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$tmp_installer" "$NVM_INSTALL_URL" || { rm -f "$tmp_installer"; exit 1; }
  else
    rm -f "$tmp_installer"
    echo "Error: curl or wget is required to install nvm." >&2
    exit 1
  fi

  expected_sha256="${AGENT_KIT_NVM_INSTALL_SHA256:-$NVM_INSTALL_SHA256}"
  actual_sha256=$(file_sha256 "$tmp_installer") || { rm -f "$tmp_installer"; exit 1; }
  if [ "$actual_sha256" != "$expected_sha256" ]; then
    rm -f "$tmp_installer"
    echo "Error: nvm installer SHA-256 mismatch (expected ${expected_sha256}, got ${actual_sha256})." >&2
    exit 1
  fi

  bash "$tmp_installer" || { rm -f "$tmp_installer"; exit 1; }
  rm -f "$tmp_installer"
  SETUP_INSTALLED_NVM=1
}

is_wsl() {
  [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ] || [ -n "${WSL_DISTRO_NAME:-}" ]
}

has_npm() {
  npm_cmd=$(command -v npm 2>/dev/null) || return 1
  case "$npm_cmd" in
    */*)
      if is_wsl && [ -f "${npm_cmd%/*}/npm.cmd" ]; then
        return 1
      fi
      ;;
  esac
  return 0
}

ensure_npm() {
  if has_npm; then
    return 0
  fi

  load_nvm || true
  if has_npm; then
    return 0
  fi

  if ! command -v nvm >/dev/null 2>&1; then
    install_nvm
    if ! load_nvm; then
      echo "Error: nvm installed, but ${NVM_DIR}/nvm.sh could not be loaded." >&2
      exit 1
    fi
  fi

  if ! has_npm; then
    echo "Installing Node.js LTS (with npm) via nvm..."
    set +e
    nvm install --lts
    install_status=$?
    if [ "$install_status" -eq 0 ]; then
      nvm_current=$(nvm current)
      if [ -n "$nvm_current" ] && [ "$nvm_current" != "none" ] && [ "$nvm_current" != "system" ]; then
        nvm alias default "$nvm_current" >/dev/null 2>&1 || true
        nvm use "$nvm_current" >/dev/null 2>&1 || true
      fi
    fi
    set -e
    if [ "$install_status" -ne 0 ]; then
      echo "Error: failed to install Node.js LTS via nvm." >&2
      exit "$install_status"
    fi
    SETUP_INSTALLED_NVM=1
  fi

  if ! has_npm || ! command -v node >/dev/null 2>&1; then
    echo "Error: node and npm are still unavailable on PATH after nvm setup." >&2
    exit 1
  fi
}

ensure_npm

if [ -n "$BIN_DIR_FILE" ]; then
  npm_path=$(command -v npm)
  printf '%s\n' "$(dirname -- "$npm_path")" > "$BIN_DIR_FILE"
fi

if [ "$ENSURE_NPM_ONLY" -eq 1 ]; then
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is not available on PATH." >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- install
else
  case "$1" in
    -*) set -- install "$@" ;;
  esac
fi

node "$REPO_DIR/kit.mjs" "$@"

if [ "$RUN_DOCTOR" -eq 1 ] && [ "$1" = "install" ]; then
  if ! command -v pi >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    npm_prefix=$(npm prefix -g 2>/dev/null || true)
    if [ -n "$npm_prefix" ] && [ -d "$npm_prefix/bin" ]; then
      PATH="$npm_prefix/bin:$PATH"
      export PATH
    fi
  fi
  echo ""
  node "$REPO_DIR/kit.mjs" doctor
fi

if [ "$SETUP_INSTALLED_NVM" -eq 1 ]; then
  echo "Note: Open a new terminal (or source your shell profile) to use nvm, node, and npm in future shells."
fi
