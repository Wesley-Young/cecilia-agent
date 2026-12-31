import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export interface ResolvedBinary {
  command: string;
  env: NodeJS.ProcessEnv;
}

function expandHome(raw: string): string {
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homedir(), raw.slice(2));
  }
  return raw;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function buildExtraSearchPaths(): string[] {
  const home = homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [
      join(home, '.local', 'bin'),
      join(appData, 'npm'),
      join(localAppData, 'pnpm'),
      join(home, '.bun', 'bin'),
      join(home, '.cargo', 'bin'),
    ];
  }

  return [
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, '.npm-global', 'bin'),
    join(home, '.pnpm-global', 'bin'),
    join(home, 'Library', 'pnpm'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
  ];
}

function buildEnrichedEnv(): { env: NodeJS.ProcessEnv; pathEntries: string[] } {
  const currentPath = process.env.PATH ?? '';
  const seen = new Set<string>();
  const entries: string[] = [];

  for (const part of [...currentPath.split(delimiter), ...buildExtraSearchPaths()]) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(trimmed);
  }

  return {
    env: {
      ...process.env,
      PATH: entries.join(delimiter),
    },
    pathEntries: entries,
  };
}

/**
 * Resolves a local ACP binary command even when Electron is launched from a GUI environment (e.g. macOS Finder/Dock)
 * that does not inherit the user's interactive shell PATH (such as `~/.local/bin` or `/opt/homebrew/bin`).
 */
export function resolveAcpBinary(rawCommand: string): ResolvedBinary {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    throw new Error('请填写 ACP 可执行命令');
  }

  const { env, pathEntries } = buildEnrichedEnv();
  const expanded = expandHome(trimmed);

  // Explicit path (absolute or relative with path separators).
  if (isAbsolute(expanded) || expanded.includes('/') || expanded.includes('\\')) {
    if (isExecutableFile(expanded)) {
      return { command: expanded, env };
    }
    throw new Error(`未找到可执行文件：${expanded}`);
  }

  const winExts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  for (const dir of pathEntries) {
    for (const ext of winExts) {
      const candidate = join(
        dir,
        ext && !expanded.toLowerCase().endsWith(ext.toLowerCase()) ? `${expanded}${ext}` : expanded,
      );
      if (isExecutableFile(candidate)) {
        return { command: candidate, env };
      }
    }
  }

  throw new Error(`未在 PATH 或常见目录中找到命令「${trimmed}」，请确认已安装或填写绝对路径`);
}
