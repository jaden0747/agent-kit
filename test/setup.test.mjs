import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const isWin = process.platform === 'win32';
const repoRoot = new URL('..', import.meta.url);

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-kit-setup-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function findHostBin(name) {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function makeHermeticBin(t, names = ['dirname', 'mktemp', 'rm', 'mkdir', 'bash', 'cat', 'chmod', 'git']) {
  const binDir = makeTempDir(t);
  for (const name of names) {
    const bin = findHostBin(name);
    if (!bin) throw Error(`Required host binary not found: ${name}`);
    symlinkSync(bin, join(binDir, name));
  }
  const hasher = ['sha256sum', 'shasum', 'openssl'].find(name => findHostBin(name));
  if (!hasher) throw Error('Required host hash binary (sha256sum, shasum, or openssl) not found');
  symlinkSync(findHostBin(hasher), join(binDir, hasher));
  return binDir;
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function makeFakeRepo(t) {
  const repo = makeTempDir(t);
  for (const file of ['kit.mjs', 'doctor.mjs', 'update.mjs', 'setup.sh', 'setup.ps1']) {
    copyFileSync(new URL(`./${file}`, repoRoot), join(repo, file));
  }
  cpSync(new URL('./lib', repoRoot), join(repo, 'lib'), { recursive: true });
  if (!isWin) chmodSync(join(repo, 'setup.sh'), 0o755);
  writeFileSync(join(repo, 'kit.json'), JSON.stringify({ pi: '1.10.0', settings: { packages: [] } }));
  return repo;
}

function writeMockCurlAndNvm(binDir, logFile, { failDownload = false, profileCheck = '$HOME/.zshrc' } = {}) {
  const nodeExec = process.execPath;
  if (failDownload) {
    writeExecutable(join(binDir, 'curl'), `#!/bin/sh
echo "curl $*" >> "${logFile}"
exit 22
`);
    return { sha256: '' };
  }

  const installerBody = `#!/usr/bin/env bash
set -e
echo "nvm-installer NVM_DIR=$NVM_DIR" >> "${logFile}"
if [ -f "${profileCheck}" ]; then
  echo "profile-ready:${profileCheck}" >> "${logFile}"
fi
mkdir -p "$NVM_DIR"
cat > "$NVM_DIR/nvm.sh" <<'NVMSH'
nvm() {
  echo "nvm $*" >> "${logFile}"
  case "$1" in
    install)
      ver_bin="$NVM_DIR/versions/node/v22.19.0/bin"
      mkdir -p "$ver_bin"
      cat > "$ver_bin/node" <<'NODEEOF'
#!/bin/sh
exec "${nodeExec}" "$@"
NODEEOF
      chmod +x "$ver_bin/node"
      cat > "$ver_bin/npm" <<'NPMEOF'
#!/bin/sh
echo "npm $*" >> "${logFile}"
if [ "$1" = "--version" ]; then
  echo "10.9.0"
  exit 0
fi
if [ "$1" = "install" ] && [ "$2" = "--global" ]; then
  self_dir=$(dirname "$0")
  cat > "$self_dir/pi" <<'PIEOF'
#!/bin/sh
echo "1.10.0"
PIEOF
  chmod +x "$self_dir/pi"
  exit 0
fi
exit 0
NPMEOF
      chmod +x "$ver_bin/npm"
      PATH="$ver_bin:$PATH"
      export PATH
      NVM_CURRENT_VERSION="v22.19.0"
      return 0
      ;;
    current)
      echo "${'$'}{NVM_CURRENT_VERSION:-none}"
      return 0
      ;;
    alias|use)
      return 0
      ;;
  esac
}
NVMSH
`;
  const sha256 = createHash('sha256').update(installerBody).digest('hex');

  writeExecutable(join(binDir, 'curl'), `#!/bin/sh
echo "curl $*" >> "${logFile}"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    out="$2"
    shift 2
  else
    shift
  fi
done
cat > "$out" <<'INSTALLER'
${installerBody}INSTALLER
`);
  return { sha256, installerBody };
}

test('setup.sh skips nvm installation when npm is already installed, updates existing pi, and runs doctor', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');
  const piVerFile = join(home, 'pi-version');
  writeFileSync(piVerFile, '1.9.0\n');

  writeExecutable(join(binDir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  writeExecutable(join(binDir, 'npm'), `#!/bin/sh\necho "npm $*" >> "${logFile}"\necho "10.9.0"\n`);
  writeExecutable(join(binDir, 'pi'), `#!/bin/sh
echo "pi $*" >> "${logFile}"
if [ "$1" = "update" ]; then
  echo "1.10.0" > "${piVerFile}"
  echo "Updated pi from 1.9.0 to 1.10.0"
  exit 0
fi
cat "${piVerFile}"
`);
  writeExecutable(join(binDir, 'curl'), `#!/bin/sh\necho "curl-should-not-run" >> "${logFile}"\nexit 99\n`);

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
  };

  const out = execFileSync('/bin/sh', [join(repo, 'setup.sh')], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');
  assert.match(out, /Updated pi from 1\.9\.0 to 1\.10\.0/);
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
  assert.match(out, /0 failures,/);
  assert.doesNotMatch(out, /Open a new terminal/);
  assert.equal(existsSync(join(home, '.nvm')), false);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
  assert.match(log, /^pi update --self --no-approve$/m);
  assert.equal(readFileSync(piVerFile, 'utf8').trim(), '1.10.0');
  assert.ok(!log.includes('curl-should-not-run'));

  // --no-doctor skips doctor and --no-pi-update skips pi update --self
  writeFileSync(logFile, '');
  const noDocOut = execFileSync('/bin/sh', [join(repo, 'setup.sh'), '--no-doctor', '--no-pi-update'], { env, encoding: 'utf8' });
  assert.match(noDocOut, /Ready:/);
  assert.doesNotMatch(noDocOut, /Agent Kit Doctor/);
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /^pi update /m);

  // update.mjs --offline skips git pull and pi update --self
  writeFileSync(logFile, '');
  execFileSync(process.execPath, [join(repo, 'update.mjs'), '--offline'], { env, encoding: 'utf8' });
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /^pi update /m);
});

test('kit.mjs install warns and continues with existing pi when pi update --self fails', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);

  writeExecutable(join(binDir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  writeExecutable(join(binDir, 'npm'), '#!/bin/sh\necho "10.9.0"\n');
  writeExecutable(join(binDir, 'pi'), `#!/bin/sh
if [ "$1" = "update" ]; then
  echo "Error: Could not determine latest pi version." >&2
  exit 1
fi
echo "1.10.0"
`);

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
  };

  const out = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /Ready:/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
});

test('setup.sh installs nvm and Node LTS with npm when npm is missing', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');

  const { sha256 } = writeMockCurlAndNvm(binDir, logFile);

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
    AGENT_KIT_NVM_INSTALL_SHA256: sha256,
  };

  const out = execFileSync('/bin/sh', [join(repo, 'setup.sh')], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(log, /curl .*https:\/\/raw\.githubusercontent\.com\/nvm-sh\/nvm\/v0\.42\.0\/install\.sh/);
  assert.match(log, new RegExp(`nvm-installer NVM_DIR=${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.nvm`));
  assert.match(log, new RegExp(`profile-ready:${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.zshrc`));
  assert.match(log, /^nvm install --lts$/m);
  assert.match(log, /^nvm alias default v22\.19\.0$/m);
  assert.match(log, /^npm install --global @earendil-works\/pi-coding-agent@latest$/m);
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
  assert.match(out, /0 failures,/);
  assert.match(out, /Open a new terminal/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
  assert.equal(existsSync(join(home, '.agent-kit-state.json')), true);
});

test('setup.sh refuses to run nvm installer when SHA-256 checksum does not match', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');

  writeMockCurlAndNvm(binDir, logFile);

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
  };

  assert.throws(
    () => execFileSync('/bin/sh', [join(repo, 'setup.sh')], { env, stdio: 'pipe', encoding: 'utf8' }),
    err => err.status !== 0 && /SHA-256 mismatch/.test(err.stderr)
  );
  assert.equal(existsSync(join(home, '.nvm/nvm.sh')), false);
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /nvm-installer/);
});

test('setup.sh loads existing nvm without reinstalling it when nvm already has npm', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');
  const nvmDir = join(home, '.nvm');
  const verBin = join(nvmDir, 'versions/node/v22.19.0/bin');

  mkdirSync(verBin, { recursive: true });
  writeExecutable(join(verBin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  writeExecutable(join(verBin, 'npm'), `#!/bin/sh\necho "10.9.0"\n`);
  writeExecutable(join(verBin, 'pi'), `#!/bin/sh\necho "1.10.0"\n`);
  writeFileSync(join(nvmDir, 'nvm.sh'), `PATH="${verBin}:$PATH"\nexport PATH\nnvm() { echo "nvm $*" >> "${logFile}"; }\n`);
  writeExecutable(join(binDir, 'curl'), `#!/bin/sh\necho "curl-should-not-run" >> "${logFile}"\nexit 99\n`);

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
  };

  const out = execFileSync('/bin/sh', [join(repo, 'setup.sh')], { env, encoding: 'utf8' });
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
  assert.doesNotMatch(out, /Open a new terminal/);
  assert.equal(existsSync(logFile), false);
});

test('node kit.mjs install bootstraps nvm and npm when npm is missing from PATH', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');

  const { sha256 } = writeMockCurlAndNvm(binDir, logFile);

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
    AGENT_KIT_NVM_INSTALL_SHA256: sha256,
  };

  const out = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install'], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(log, /^nvm install --lts$/m);
  assert.match(log, /^npm install --global @earendil-works\/pi-coding-agent@latest$/m);
  assert.match(out, /Ready:/);
  assert.match(out, /Open a new terminal/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
});

test('setup.sh fails cleanly when downloading nvm installer fails', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');

  writeMockCurlAndNvm(binDir, logFile, { failDownload: true });

  const env = {
    HOME: home,
    PATH: binDir,
    SHELL: '/bin/zsh',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
  };

  assert.throws(
    () => execFileSync('/bin/sh', [join(repo, 'setup.sh')], { env, stdio: 'pipe' }),
    err => err.status !== 0
  );
  assert.equal(existsSync(join(home, '.nvm/nvm.sh')), false);
});

test('setup.sh works with bash profile, XDG_CONFIG_HOME, and wget fallback (dash/sh)', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const xdg = join(home, '.config');
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const logFile = join(home, 'calls.log');

  const { sha256 } = writeMockCurlAndNvm(binDir, logFile, { profileCheck: '$HOME/.bashrc' });
  // Replace curl with wget to exercise Linux wget fallback
  const curlScript = readFileSync(join(binDir, 'curl'), 'utf8');
  rmSync(join(binDir, 'curl'));
  writeExecutable(join(binDir, 'wget'), curlScript
    .replace('echo "curl $*"', 'echo "wget $*"')
    .replace('"$1" = "-o"', '"$1" = "-qO"')
  );

  const env = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: binDir,
    SHELL: '/bin/bash',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
    AGENT_KIT_NVM_INSTALL_SHA256: sha256,
  };

  const shell = existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';
  const out = execFileSync(shell, [join(repo, 'setup.sh')], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(log, /wget -qO .*https:\/\/raw\.githubusercontent\.com\/nvm-sh\/nvm\/v0\.42\.0\/install\.sh/);
  assert.match(log, new RegExp(`nvm-installer NVM_DIR=${xdg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/nvm`));
  assert.match(log, new RegExp(`profile-ready:${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.bashrc`));
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
});

test('setup.sh ignores Windows npm.cmd shims under WSL and installs Linux nvm + npm', { skip: isWin }, t => {
  const home = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeHermeticBin(t);
  const winNodeDir = makeTempDir(t);
  const logFile = join(home, 'calls.log');

  writeExecutable(join(winNodeDir, 'npm'), '#!/bin/sh\necho "win-npm"\n');
  writeFileSync(join(winNodeDir, 'npm.cmd'), '@echo win-npm\r\n');
  const { sha256 } = writeMockCurlAndNvm(binDir, logFile, { profileCheck: '$HOME/.bashrc' });

  const env = {
    HOME: home,
    WSL_DISTRO_NAME: 'Ubuntu',
    PATH: `${binDir}:${winNodeDir}`,
    SHELL: '/bin/bash',
    TMPDIR: tmpdir(),
    PI_CODING_AGENT_DIR: '',
    AGENT_KIT_NVM_INSTALL_SHA256: sha256,
  };

  const out = execFileSync('/bin/sh', [join(repo, 'setup.sh')], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(log, /^nvm install --lts$/m);
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
});

test('setup.ps1 installs NVM for Windows and LTS Node/npm only when npm is missing', () => {
  const ps1 = readFileSync(new URL('./setup.ps1', repoRoot), 'utf8');
  assert.match(ps1, /\[switch\]\$EnsureNpmOnly/);
  assert.match(ps1, /\[switch\]\$NoDoctor/);
  assert.match(ps1, /\[string\]\$BinDirFile/);
  assert.match(ps1, /if \(Find-App 'npm'\) \{ return \}/);
  assert.match(ps1, /\$script:InstalledNvm = \$false/);
  assert.match(ps1, /AuthorSoftware\.NVMWindows/);
  assert.match(ps1, /& \$nvmExe install lts/);
  assert.match(ps1, /& \$nvmExe use lts/);
  assert.match(ps1, /UTF8Encoding\]::new\(\$false\)/);
});

function findCleanWinGitDir() {
  for (const raw of (process.env.PATH ?? '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !existsSync(join(dir, 'git.exe'))) continue;
    const hasConflict = ['node.exe', 'npm.cmd', 'npm.exe', 'winget.exe', 'pi.cmd', 'pi.exe'].some(f => existsSync(join(dir, f)));
    if (!hasConflict) return dir;
  }
  return null;
}

function makeWinEnv(home, localAppData, binDir, extra = {}) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const gitDir = findCleanWinGitDir();
  const pathEntries = [binDir, `${sysRoot}\\System32`, `${sysRoot}\\System32\\WindowsPowerShell\\v1.0`];
  if (gitDir) pathEntries.push(gitDir);
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    NVM_HOME: '',
    NVM_SYMLINK: '',
    PI_CODING_AGENT_DIR: '',
    AGENT_KIT_SKIP_REGISTRY_PATH: '1',
    PATH: pathEntries.join(';'),
    ...extra,
  };
}

function makeWinMocks(t, logFile) {
  const mockDir = makeTempDir(t);
  const nodeSrc = join(mockDir, 'node.cmd');
  const npmSrc = join(mockDir, 'npm.cmd');
  const nvmSrc = join(mockDir, 'nvm.cmd');
  writeFileSync(nodeSrc, `@"${process.execPath}" %*\r\n`);
  writeFileSync(npmSrc, [
    '@echo off',
    `echo npm %*>>"${logFile}"`,
    'if "%~1"=="--version" (',
    '  echo 10.9.0',
    '  exit /b 0',
    ')',
    'if "%~1"=="install" if "%~2"=="--global" (',
    '  > "%~dp0pi.cmd" echo @echo 1.10.0',
    '  exit /b 0',
    ')',
    'exit /b 0',
    '',
  ].join('\r\n'));
  writeFileSync(nvmSrc, [
    '@echo off',
    `echo nvm %*>>"${logFile}"`,
    'if "%~1"=="install" (',
    '  mkdir "%LOCALAPPDATA%\\Author Software\\nvm\\.nodejs" 2>nul',
    `  copy /y "${nodeSrc}" "%LOCALAPPDATA%\\Author Software\\nvm\\.nodejs\\node.cmd" >nul`,
    `  copy /y "${npmSrc}" "%LOCALAPPDATA%\\Author Software\\nvm\\.nodejs\\npm.cmd" >nul`,
    ')',
    'exit /b 0',
    '',
  ].join('\r\n'));
  return { nodeSrc, npmSrc, nvmSrc };
}

test('setup.ps1 skips nvm when npm is already on PATH, updates existing pi, and runs doctor (Windows)', { skip: !isWin }, t => {
  const home = makeTempDir(t);
  const localAppData = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeTempDir(t);
  const logFile = join(home, 'calls.log');
  const piVerFile = join(home, 'pi-version');
  writeFileSync(piVerFile, '1.9.0\r\n');

  writeFileSync(join(binDir, 'node.cmd'), `@"${process.execPath}" %*\r\n`);
  writeFileSync(join(binDir, 'npm.cmd'), `@echo off\r\necho npm %*>>"${logFile}"\r\necho 10.9.0\r\n`);
  writeFileSync(join(binDir, 'pi.cmd'), [
    '@echo off',
    `echo pi %*>>"${logFile}"`,
    'if "%~1"=="update" (',
    `  > "${piVerFile}" echo 1.10.0`,
    '  echo Updated pi from 1.9.0 to 1.10.0',
    '  exit /b 0',
    ')',
    `type "${piVerFile}"`,
    '',
  ].join('\r\n'));
  writeFileSync(join(binDir, 'winget.cmd'), `@echo off\r\necho winget-should-not-run>>"${logFile}"\r\nexit /b 99\r\n`);

  const env = makeWinEnv(home, localAppData, binDir);
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(repo, 'setup.ps1')], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(out, /Updated pi from 1\.9\.0 to 1\.10\.0/);
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
  assert.match(out, /0 failures,/);
  assert.doesNotMatch(out, /Open a new PowerShell window/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
  assert.match(log, /^pi update --self --no-approve\r?$/m);
  assert.equal(readFileSync(piVerFile, 'utf8').trim(), '1.10.0');
  assert.ok(!log.includes('winget-should-not-run'));

  // -NoDoctor skips doctor and --no-pi-update skips pi update --self
  writeFileSync(logFile, '');
  const noDocOut = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(repo, 'setup.ps1'), '-NoDoctor', '--no-pi-update'], { env, encoding: 'utf8' });
  assert.match(noDocOut, /Ready:/);
  assert.doesNotMatch(noDocOut, /Agent Kit Doctor/);
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /^pi update /m);

  // update.mjs --offline skips git pull and pi update --self
  writeFileSync(logFile, '');
  execFileSync(process.execPath, [join(repo, 'update.mjs'), '--offline'], { env, encoding: 'utf8' });
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /^pi update /m);
});

test('kit.mjs install warns and continues when pi update --self fails (Windows)', { skip: !isWin }, t => {
  const home = makeTempDir(t);
  const localAppData = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeTempDir(t);

  writeFileSync(join(binDir, 'node.cmd'), `@"${process.execPath}" %*\r\n`);
  writeFileSync(join(binDir, 'npm.cmd'), '@echo 10.9.0\r\n');
  writeFileSync(join(binDir, 'pi.cmd'), [
    '@echo off',
    'if "%~1"=="update" (',
    '  echo Error: Could not determine latest pi version. 1>&2',
    '  exit /b 1',
    ')',
    'echo 1.10.0',
    '',
  ].join('\r\n'));

  const env = makeWinEnv(home, localAppData, binDir);
  const out = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /Ready:/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
});

test('setup.ps1 installs NVM for Windows and Node LTS when npm is missing (Windows)', { skip: !isWin }, t => {
  const home = makeTempDir(t);
  const localAppData = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeTempDir(t);
  const logFile = join(home, 'calls.log');
  const { nvmSrc } = makeWinMocks(t, logFile);

  writeFileSync(join(binDir, 'winget.cmd'), [
    '@echo off',
    `echo winget %*>>"${logFile}"`,
    'mkdir "%LOCALAPPDATA%\\Author Software\\nvm" 2>nul',
    `copy /y "${nvmSrc}" "%LOCALAPPDATA%\\Author Software\\nvm\\nvm.cmd" >nul`,
    'exit /b 0',
    '',
  ].join('\r\n'));

  const env = makeWinEnv(home, localAppData, binDir);
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(repo, 'setup.ps1')], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(log, /winget install -e --id AuthorSoftware\.NVMWindows/);
  assert.match(log, /^nvm install lts\r?$/m);
  assert.match(log, /^nvm use lts\r?$/m);
  assert.match(log, /^npm install --global @earendil-works\/pi-coding-agent@latest\r?$/m);
  assert.match(out, /Ready:/);
  assert.match(out, /Agent Kit Doctor/);
  assert.match(out, /0 failures,/);
  assert.match(out, /Open a new PowerShell window/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
});

test('node kit.mjs install bootstraps NVM for Windows and npm when npm is missing (Windows)', { skip: !isWin }, t => {
  const home = makeTempDir(t);
  const localAppData = makeTempDir(t);
  const repo = makeFakeRepo(t);
  const binDir = makeTempDir(t);
  const logFile = join(home, 'calls.log');
  const { nvmSrc } = makeWinMocks(t, logFile);

  writeFileSync(join(binDir, 'winget.cmd'), [
    '@echo off',
    `echo winget %*>>"${logFile}"`,
    'mkdir "%LOCALAPPDATA%\\Author Software\\nvm" 2>nul',
    `copy /y "${nvmSrc}" "%LOCALAPPDATA%\\Author Software\\nvm\\nvm.cmd" >nul`,
    'exit /b 0',
    '',
  ].join('\r\n'));

  const env = makeWinEnv(home, localAppData, binDir);
  const out = execFileSync(process.execPath, [join(repo, 'kit.mjs'), 'install'], { env, encoding: 'utf8' });
  const log = readFileSync(logFile, 'utf8');

  assert.match(log, /winget install -e --id AuthorSoftware\.NVMWindows/);
  assert.match(log, /^nvm install lts\r?$/m);
  assert.match(log, /^nvm use lts\r?$/m);
  assert.match(log, /^npm install --global @earendil-works\/pi-coding-agent@latest\r?$/m);
  assert.match(out, /Ready:/);
  assert.match(out, /Open a new PowerShell window/);
  assert.equal(existsSync(join(home, '.pi/agent/settings.json')), true);
});
