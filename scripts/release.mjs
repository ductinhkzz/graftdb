#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE_PACKAGE_JSONS = [
  'package.json',
  'packages/contracts/package.json',
  'packages/core/package.json',
  'packages/adapters/package.json',
  'apps/cli/package.json',
  'apps/studio/package.json',
];

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

function usageError(message) {
  console.error(
    `${message}\n\nUsage: pnpm run release <patch|minor|major|X.Y.Z> [--dry-run] [--push]`,
  );
  process.exit(2);
}

function parseArgs(argv) {
  let target = undefined;
  let dryRun = false;
  let shouldPush = false;

  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--push') {
      shouldPush = true;
    } else if (arg.startsWith('-')) {
      usageError(`Unknown option: ${arg}`);
    } else if (target === undefined) {
      target = arg;
    } else {
      usageError(`Unexpected extra argument: ${arg}`);
    }
  }

  if (target === undefined) {
    usageError('Missing release target version or bump type.');
  }

  return { target, dryRun, shouldPush };
}

function computeNextVersion(currentVersion, target) {
  const currentMatch = SEMVER_PATTERN.exec(currentVersion);
  if (currentMatch === null) {
    throw new Error(`Current package.json version is not valid X.Y.Z SemVer: ${currentVersion}`);
  }

  const major = Number(currentMatch[1]);
  const minor = Number(currentMatch[2]);
  const patch = Number(currentMatch[3]);

  if (target === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (target === 'minor') return `${major}.${minor + 1}.0`;
  if (target === 'major') return `${major + 1}.0.0`;

  if (!SEMVER_PATTERN.test(target)) {
    usageError(`Invalid version target "${target}". Use patch, minor, major, or X.Y.Z.`);
  }
  if (target === currentVersion) {
    throw new Error(`Target version ${target} matches the current version.`);
  }
  return target;
}

function readPackageJson(absPath) {
  const raw = readFileSync(absPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof parsed.version !== 'string' ||
    parsed.version.length === 0
  ) {
    throw new Error(`Invalid package.json (missing string version): ${absPath}`);
  }
  return { raw, parsed };
}

function runCommand(command, args, cwd, inherit = true) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

function main() {
  const { target, dryRun, shouldPush } = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const rootPkg = readPackageJson(join(repoRoot, 'package.json'));
  const currentVersion = rootPkg.parsed.version;
  const nextVersion = computeNextVersion(currentVersion, target);
  const tagName = `v${nextVersion}`;

  if (dryRun) {
    console.log(`Dry run: ${currentVersion} -> ${nextVersion} (tag ${tagName})`);
    console.log('Files that would be updated:');
    for (const relPath of WORKSPACE_PACKAGE_JSONS) {
      console.log(`  - ${relPath}`);
    }
    return;
  }

  const dirtyStatus = runCommand('git', ['status', '--porcelain'], repoRoot, false).trim();
  if (dirtyStatus.length > 0) {
    throw new Error('Working tree must be clean before creating a release.');
  }

  const branch = runCommand('git', ['branch', '--show-current'], repoRoot, false).trim();
  if (branch !== 'main') {
    throw new Error(`Releases must be cut from main (current branch: ${branch || 'detached'}).`);
  }

  const existingTag = runCommand('git', ['tag', '--list', tagName], repoRoot, false).trim();
  if (existingTag.length > 0) {
    throw new Error(`Tag ${tagName} already exists locally.`);
  }

  for (const relPath of WORKSPACE_PACKAGE_JSONS) {
    const absPath = join(repoRoot, relPath);
    const { raw, parsed } = readPackageJson(absPath);
    const trailingNewline = raw.endsWith('\n') ? '\n' : '';
    parsed.version = nextVersion;
    writeFileSync(absPath, `${JSON.stringify(parsed, null, 2)}${trailingNewline}`, 'utf8');
  }

  console.log(`Updated ${WORKSPACE_PACKAGE_JSONS.length} workspace manifests to ${nextVersion}.`);
  runCommand('pnpm', ['format'], repoRoot);
  runCommand('pnpm', ['check'], repoRoot);

  runCommand('git', ['add', '--', ...WORKSPACE_PACKAGE_JSONS], repoRoot);
  runCommand('git', ['commit', '-m', `chore(release): ${tagName}`], repoRoot);
  runCommand('git', ['tag', '-a', tagName, '-m', `Release ${tagName}`], repoRoot);

  if (shouldPush) {
    runCommand('git', ['push', 'origin', 'main', tagName], repoRoot);
    console.log(`Pushed main and ${tagName}. GitHub Actions will publish npm + Release.`);
  } else {
    console.log(`Created commit and tag ${tagName}. Run:`);
    console.log(`  git push origin main ${tagName}`);
  }
}

main();
