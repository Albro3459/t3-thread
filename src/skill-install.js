import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigurationError, T3ThreadError } from "./errors.js";

export const SKILL_NAME = "t3-thread";
export const SKILL_FILES = Object.freeze([
  "SKILL.md",
  "references/cli.md",
  "references/workflows.md",
  "agents/openai.yaml",
]);

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLED_SKILL_ROOT = path.join(PACKAGE_ROOT, "skills", SKILL_NAME);

export class SkillInstallationError extends T3ThreadError {
  constructor(message, details = {}, cause) {
    super(message, {
      code: "SKILL_INSTALL_FAILED",
      exitCode: 3,
      details,
      cause,
    });
    this.name = "SkillInstallationError";
  }
}

export const SKILL_TARGETS = Object.freeze(["agents", "claude", "codex"]);

function resolveHomeDirectory(homeDirectory = os.homedir()) {
  if (typeof homeDirectory !== "string" || homeDirectory.trim() === "") {
    throw new ConfigurationError("homeDirectory must be a non-empty path.", {
      field: "homeDirectory",
    });
  }

  return path.resolve(homeDirectory);
}

function homeFromEnv(value, fallback) {
  return value === undefined || value === "" ? fallback : path.resolve(value);
}

// agents keeps one copy in ~/.agents/skills, which Codex reads, and links it for Claude Code,
// which only reads <claude home>/skills. Each target clears this skill's copies it doesn't use
export function resolveSkillInstallTarget(target, {
  homeDirectory = os.homedir(),
  env = process.env,
} = {}) {
  const home = resolveHomeDirectory(homeDirectory);
  const claudeHome = homeFromEnv(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"));
  const codexHome = homeFromEnv(env.CODEX_HOME, path.join(home, ".codex"));
  const agentsSkill = path.join(home, ".agents", "skills", SKILL_NAME);
  const claudeSkill = path.join(claudeHome, "skills", SKILL_NAME);
  const codexSkill = path.join(codexHome, "skills", SKILL_NAME);

  let destination;
  let claudeLink = null;
  let stale;
  if (target === "agents") {
    destination = agentsSkill;
    claudeLink = claudeSkill;
    stale = [codexSkill];
  } else if (target === "claude") {
    destination = claudeSkill;
    stale = [agentsSkill, codexSkill];
  } else if (target === "codex") {
    destination = agentsSkill;
    stale = [claudeSkill, codexSkill];
  } else {
    throw new ConfigurationError("Skill target must be agents, claude, or codex.", {
      field: "target",
      value: target,
    });
  }

  return Object.freeze({
    target,
    claudeHome,
    codexHome,
    destination,
    claudeLink,
    stale: Object.freeze(stale),
  });
}

export function bundledSkillRoot() {
  return BUNDLED_SKILL_ROOT;
}

function ensureRegularFile(filePath, details) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    throw new SkillInstallationError("A bundled skill file is missing.", {
      ...details,
      path: filePath,
      reason: error?.code === "ENOENT" ? "missing" : "unreadable",
    }, error);
  }

  if (!stat.isFile()) {
    throw new SkillInstallationError("A bundled skill entry is not a regular file.", {
      ...details,
      path: filePath,
      reason: stat.isSymbolicLink() ? "symlink" : "not-file",
    });
  }
}

export function validateBundledSkill(sourceRoot = BUNDLED_SKILL_ROOT) {
  if (typeof sourceRoot !== "string" || sourceRoot.trim() === "") {
    throw new SkillInstallationError("Bundled skill source must be a non-empty path.", {
      field: "sourceRoot",
    });
  }

  const resolvedSourceRoot = path.resolve(sourceRoot);
  let stat;
  try {
    stat = fs.lstatSync(resolvedSourceRoot);
  } catch (error) {
    throw new SkillInstallationError("Bundled skill source was not found.", {
      sourceRoot: resolvedSourceRoot,
      reason: error?.code === "ENOENT" ? "missing" : "unreadable",
    }, error);
  }

  if (!stat.isDirectory()) {
    throw new SkillInstallationError("Bundled skill source must be a directory.", {
      sourceRoot: resolvedSourceRoot,
    });
  }

  for (const relativePath of SKILL_FILES) {
    ensureRegularFile(path.join(resolvedSourceRoot, relativePath), {
      sourceRoot: resolvedSourceRoot,
      relativePath,
    });
  }

  return resolvedSourceRoot;
}

function copyBundledSkill(sourceRoot, destination) {
  for (const relativePath of SKILL_FILES) {
    const sourcePath = path.join(sourceRoot, relativePath);
    const destinationPath = path.join(destination, relativePath);
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
  }
}

function existingPath(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function assertNoSymlinkedSkillParent(skillsRoot, details) {
  const parentRoot = path.dirname(skillsRoot);
  let current = skillsRoot;

  while (true) {
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new SkillInstallationError(
          "The selected skills directory or its parent is a symbolic link; refusing to write through it.",
          {
            ...details,
            path: current,
            reason: "symlink",
          },
        );
      }
    } catch (error) {
      if (error instanceof T3ThreadError) throw error;
      if (error?.code !== "ENOENT") throw error;
    }

    if (current === parentRoot) break;
    current = path.dirname(current);
  }
}

export function installBundledSkill(target, {
  homeDirectory = os.homedir(),
  env = process.env,
  sourceRoot = BUNDLED_SKILL_ROOT,
} = {}) {
  const source = validateBundledSkill(sourceRoot);
  const plan = resolveSkillInstallTarget(target, { homeDirectory, env });
  const { destination, claudeHome } = plan;
  const hasClaudeHome = existingPath(claudeHome);
  if (target === "claude" && !hasClaudeHome) {
    throw new SkillInstallationError(
      `No Claude home at ${claudeHome}. Start Claude Code once or set CLAUDE_CONFIG_DIR.`,
      {
        target,
        claudeHome,
        reason: "missing-claude-home",
      },
    );
  }

  const claudeLink = hasClaudeHome ? plan.claudeLink : null;
  const stale = plan.stale.filter(existingPath);
  // T3 Code runs Codex with a shadow CODEX_HOME whose skills folder links to ~/.codex/skills,
  // so only the Claude and ~/.agents skills folders must not be links
  const codexSkills = path.join(plan.codexHome, "skills");
  for (const skillPath of [destination, claudeLink, ...stale]) {
    if (skillPath === null || path.dirname(skillPath) === codexSkills) continue;
    assertNoSymlinkedSkillParent(path.dirname(skillPath), {
      target,
      skillsRoot: path.dirname(skillPath),
      destination: skillPath,
    });
  }

  const removed = [];
  try {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(destination);
    copyBundledSkill(source, destination);

    if (claudeLink) {
      fs.mkdirSync(path.dirname(claudeLink), { recursive: true });
      fs.rmSync(claudeLink, { recursive: true, force: true });
      fs.symlinkSync(destination, claudeLink, "dir");
    }

    // A stale path in a skills folder linked to one written above is the new copy or link, and one
    // in a folder linked to another stale folder was cleared with it
    const writtenFolders = [destination, claudeLink]
      .filter((skillPath) => skillPath !== null)
      .map((skillPath) => fs.realpathSync(path.dirname(skillPath)));
    for (const skillPath of stale) {
      if (!existingPath(skillPath) || writtenFolders.includes(fs.realpathSync(path.dirname(skillPath)))) continue;
      fs.rmSync(skillPath, { recursive: true, force: true });
      removed.push(skillPath);
    }
  } catch (error) {
    if (error instanceof T3ThreadError) throw error;
    throw new SkillInstallationError("Unable to install the bundled skill.", {
      target,
      source,
      destination,
      claudeLink,
      removed,
      error: error.message,
    }, error);
  }

  return Object.freeze({
    target,
    source,
    destination,
    claudeHome,
    claudeLink,
    removed: Object.freeze(removed),
    packageReadme: path.join(PACKAGE_ROOT, "README.md"),
  });
}

export const resolveBundledSkillRoot = bundledSkillRoot;
export const resolveSkillDestination = resolveSkillInstallTarget;
export const installSkill = installBundledSkill;
