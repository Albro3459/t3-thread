import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BUNDLED_SCHEMAS,
  SKILL_FILES,
  SkillInstallationError,
  bundledSkillRoot,
  formatBundledSchema,
  readBundledSchema,
  validateBundledSkill,
} from "../src/index.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const executable = path.join(projectRoot, "scripts", "t3-thread.js");
const USAGE = "t3-thread install --skills <agents|claude|codex>";

function temporaryDirectory(prefix = "t3-thread-skill-install-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanup(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

// Runs the real CLI against a temporary HOME. CLAUDE_CONFIG_DIR and CODEX_HOME come only from
// the test so a caller's own values never point the installer at a real home
function runCli(home, args, homes = {}) {
  const env = { ...process.env, HOME: home, ...homes };
  if (homes.CLAUDE_CONFIG_DIR === undefined) delete env.CLAUDE_CONFIG_DIR;
  if (homes.CODEX_HOME === undefined) delete env.CODEX_HOME;
  // Node prints an ExperimentalWarning for node:sqlite, which the CLI imports
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", executable, ...args], {
    cwd: projectRoot,
    env,
    encoding: "utf8",
  });
}

function runInstall(home, args, homes) {
  return runCli(home, ["install", ...args], homes);
}

function skillPaths(home, { claudeHome = path.join(home, ".claude"), codexHome = path.join(home, ".codex") } = {}) {
  return {
    agents: path.join(home, ".agents", "skills", "t3-thread"),
    claude: path.join(claudeHome, "skills", "t3-thread"),
    codex: path.join(codexHome, "skills", "t3-thread"),
  };
}

function expectedOutput({ target, installed, linked, skipped, removed = [] }) {
  return [
    `target=${target}`,
    `installed-skill=${installed}`,
    ...(linked ? [`linked-skill=${linked}`] : []),
    ...(skipped ? [`skipped-claude-link=no Claude home at ${skipped}`] : []),
    ...removed.map((removedPath) => `removed-skill=${removedPath}`),
    `source-skill=${bundledSkillRoot()}`,
    `package-readme=${path.join(projectRoot, "README.md")}`,
    `skill-md=${installed}/SKILL.md`,
    `references=${installed}/references`,
    "",
  ].join("\n");
}

function assertInstalledCopy(destination) {
  assert.equal(fs.lstatSync(destination).isDirectory(), true);
  for (const relativePath of SKILL_FILES) {
    assert.equal(
      fs.readFileSync(path.join(destination, relativePath), "utf8"),
      fs.readFileSync(path.join(bundledSkillRoot(), relativePath), "utf8"),
    );
  }
  assert.deepEqual(fs.readdirSync(destination).sort(), ["SKILL.md", "agents", "references"]);
}

function assertLink(linkPath, target) {
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(linkPath), target);
}

function assertMissing(filePath) {
  assert.equal(fs.lstatSync(filePath, { throwIfNoEntry: false }), undefined, filePath);
}

function parseError(result) {
  return JSON.parse(result.stderr);
}

// Entries the installer must never touch, each with a file inside to check afterwards
function writeUnrelatedEntries(home) {
  const files = [
    path.join(home, ".claude", "skills", "synced", "SKILL.md"),
    path.join(home, ".claude", "skills", ".trash", "t3-thread", "SKILL.md"),
    path.join(home, ".codex", "skills", ".system", "SKILL.md"),
    path.join(home, ".codex", "skills", "other-skill", "SKILL.md"),
    path.join(home, ".agents", "skills", "other-skill", "SKILL.md"),
  ];
  for (const filePath of files) writeFile(filePath, `keep ${filePath}\n`);
  return files;
}

function assertUnrelatedEntries(files) {
  for (const filePath of files) assert.equal(fs.readFileSync(filePath, "utf8"), `keep ${filePath}\n`);
}

test("validates the complete bundled source and rejects missing entries", () => {
  assert.equal(validateBundledSkill(bundledSkillRoot()), bundledSkillRoot());

  const source = temporaryDirectory();
  try {
    fs.writeFileSync(path.join(source, "SKILL.md"), "sanitized skill\n");
    assert.throws(
      () => validateBundledSkill(source),
      (error) => error instanceof SkillInstallationError && error.details.relativePath === "references/cli.md",
    );
  } finally {
    cleanup(source);
  }
});

test("agents installs one copy in ~/.agents, links it for Claude, and removes the legacy Codex copy", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  const unrelated = writeUnrelatedEntries(home);
  writeFile(path.join(skills.codex, "SKILL.md"), "legacy codex copy\n");

  try {
    const result = runInstall(home, ["--skills", "agents"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expectedOutput({
      target: "agents",
      installed: skills.agents,
      linked: skills.claude,
      removed: [skills.codex],
    }));
    assertInstalledCopy(skills.agents);
    assertLink(skills.claude, skills.agents);
    assertMissing(skills.codex);
    assertUnrelatedEntries(unrelated);
  } finally {
    cleanup(home);
  }
});

test("claude installs a folder in the Claude home and removes the shared and legacy copies", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  const unrelated = writeUnrelatedEntries(home);
  writeFile(path.join(skills.agents, "SKILL.md"), "shared copy\n");
  fs.symlinkSync(skills.agents, skills.claude, "dir");
  writeFile(path.join(skills.codex, "SKILL.md"), "legacy codex copy\n");

  try {
    const result = runInstall(home, ["--skills", "claude"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expectedOutput({
      target: "claude",
      installed: skills.claude,
      removed: [skills.agents, skills.codex],
    }));
    assertInstalledCopy(skills.claude);
    assertMissing(skills.agents);
    assertMissing(skills.codex);
    assertUnrelatedEntries(unrelated);
  } finally {
    cleanup(home);
  }
});

test("codex installs only in ~/.agents and removes the Claude and legacy Codex copies", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  const unrelated = writeUnrelatedEntries(home);
  writeFile(path.join(skills.claude, "SKILL.md"), "claude copy\n");
  writeFile(path.join(skills.codex, "SKILL.md"), "legacy codex copy\n");

  try {
    const result = runInstall(home, ["--skills", "codex"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expectedOutput({
      target: "codex",
      installed: skills.agents,
      removed: [skills.claude, skills.codex],
    }));
    assertInstalledCopy(skills.agents);
    assertMissing(skills.claude);
    assertMissing(skills.codex);
    assertUnrelatedEntries(unrelated);
  } finally {
    cleanup(home);
  }
});

test("codex creates ~/.agents/skills without creating the Claude or Codex home", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);

  try {
    const result = runInstall(home, ["--skills", "codex"]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, expectedOutput({ target: "codex", installed: skills.agents }));
    assertInstalledCopy(skills.agents);
    assert.deepEqual(fs.readdirSync(home), [".agents"]);
  } finally {
    cleanup(home);
  }
});

test("replaces existing skill folders in place without leaving backups", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  writeFile(path.join(skills.agents, "SKILL.md"), "edited skill\n");
  writeFile(path.join(skills.agents, "user-edited.md"), "old file\n");
  writeFile(path.join(skills.claude, "SKILL.md"), "old claude copy\n");

  try {
    const result = runInstall(home, ["--skills", "agents"]);
    assert.equal(result.status, 0);
    assertInstalledCopy(skills.agents);
    assertLink(skills.claude, skills.agents);
    assert.deepEqual(fs.readdirSync(path.dirname(skills.agents)), ["t3-thread"]);
    assert.deepEqual(fs.readdirSync(path.dirname(skills.claude)), ["t3-thread"]);

    const again = runInstall(home, ["--skills", "agents"]);
    assert.equal(again.status, 0);
    assert.equal(again.stdout, expectedOutput({ target: "agents", installed: skills.agents, linked: skills.claude }));
    assertInstalledCopy(skills.agents);
    assertLink(skills.claude, skills.agents);
  } finally {
    cleanup(home);
  }
});

test("replaces existing skill links without writing through them", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  const outside = temporaryDirectory("t3-thread-outside-");
  const sentinel = path.join(outside, "SKILL.md");
  fs.writeFileSync(sentinel, "outside\n");
  fs.mkdirSync(path.dirname(skills.agents), { recursive: true });
  fs.mkdirSync(path.dirname(skills.claude), { recursive: true });
  fs.symlinkSync(outside, skills.agents, "dir");
  fs.symlinkSync(outside, skills.claude, "dir");

  try {
    const agents = runInstall(home, ["--skills", "agents"]);
    assert.equal(agents.status, 0);
    assertInstalledCopy(skills.agents);
    assertLink(skills.claude, skills.agents);

    fs.rmSync(skills.claude);
    fs.symlinkSync(outside, skills.claude, "dir");
    const claude = runInstall(home, ["--skills", "claude"]);
    assert.equal(claude.status, 0);
    assertInstalledCopy(skills.claude);
    assertMissing(skills.agents);

    assert.deepEqual(fs.readdirSync(outside), ["SKILL.md"]);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "outside\n");
  } finally {
    cleanup(home);
    cleanup(outside);
  }
});

test("agents skips the Claude link when the Claude home is missing", () => {
  const home = temporaryDirectory();
  const claudeHome = path.join(home, "missing-claude");
  const skills = skillPaths(home, { claudeHome });

  try {
    const result = runInstall(home, ["--skills", "agents"], { CLAUDE_CONFIG_DIR: claudeHome });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expectedOutput({ target: "agents", installed: skills.agents, skipped: claudeHome }));
    assertInstalledCopy(skills.agents);
    assertMissing(claudeHome);
    assertMissing(path.join(home, ".claude"));
    assertMissing(path.join(home, ".codex"));
  } finally {
    cleanup(home);
  }
});

test("claude fails without a Claude home and changes nothing", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  writeFile(path.join(skills.agents, "SKILL.md"), "shared copy\n");
  writeFile(path.join(skills.codex, "SKILL.md"), "legacy codex copy\n");

  try {
    const result = runInstall(home, ["--skills", "claude"]);
    assert.equal(result.status, 3);
    assert.equal(result.stdout, "");
    const error = parseError(result);
    assert.equal(error.code, "SKILL_INSTALL_FAILED");
    assert.equal(error.details.reason, "missing-claude-home");
    assert.equal(error.details.claudeHome, path.join(home, ".claude"));
    assertMissing(path.join(home, ".claude"));
    assert.equal(fs.readFileSync(path.join(skills.agents, "SKILL.md"), "utf8"), "shared copy\n");
    assert.equal(fs.readFileSync(path.join(skills.codex, "SKILL.md"), "utf8"), "legacy codex copy\n");
  } finally {
    cleanup(home);
  }
});

test("uses CLAUDE_CONFIG_DIR and CODEX_HOME instead of the default homes", () => {
  const home = temporaryDirectory();
  const claudeHome = path.join(home, "custom-claude");
  const codexHome = path.join(home, "custom-codex");
  const skills = skillPaths(home, { claudeHome, codexHome });
  const defaults = skillPaths(home);
  fs.mkdirSync(claudeHome);
  writeFile(path.join(skills.codex, "SKILL.md"), "legacy codex copy\n");
  writeFile(path.join(defaults.claude, "SKILL.md"), "default claude copy\n");
  writeFile(path.join(defaults.codex, "SKILL.md"), "default codex copy\n");

  try {
    const result = runInstall(home, ["--skills", "agents"], { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, expectedOutput({
      target: "agents",
      installed: skills.agents,
      linked: skills.claude,
      removed: [skills.codex],
    }));
    assertLink(skills.claude, skills.agents);
    assertMissing(skills.codex);
    assert.equal(fs.readFileSync(path.join(defaults.claude, "SKILL.md"), "utf8"), "default claude copy\n");
    assert.equal(fs.readFileSync(path.join(defaults.codex, "SKILL.md"), "utf8"), "default codex copy\n");
  } finally {
    cleanup(home);
  }
});

test("removes the legacy Codex copy through a symlinked Codex skills folder", () => {
  const home = temporaryDirectory();
  const shadowCodexHome = path.join(home, "t3-codex-home");
  const realSkills = skillPaths(home);
  const shadowSkills = skillPaths(home, { codexHome: shadowCodexHome });
  const unrelated = writeUnrelatedEntries(home);
  writeFile(path.join(realSkills.codex, "SKILL.md"), "legacy codex copy\n");
  fs.mkdirSync(shadowCodexHome);
  fs.symlinkSync(path.dirname(realSkills.codex), path.dirname(shadowSkills.codex), "dir");

  try {
    const result = runInstall(home, ["--skills", "agents"], { CODEX_HOME: shadowCodexHome });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expectedOutput({
      target: "agents",
      installed: shadowSkills.agents,
      linked: shadowSkills.claude,
      removed: [shadowSkills.codex],
    }));
    assertMissing(realSkills.codex);
    assert.equal(fs.lstatSync(path.dirname(shadowSkills.codex)).isSymbolicLink(), true);
    assertUnrelatedEntries(unrelated);
  } finally {
    cleanup(home);
  }
});

test("keeps the installed copy when the Codex skills folder links to ~/.agents/skills", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  writeFile(path.join(skills.agents, "SKILL.md"), "shared copy\n");
  fs.mkdirSync(path.join(home, ".codex"));
  fs.symlinkSync(path.dirname(skills.agents), path.dirname(skills.codex), "dir");

  try {
    const codex = runInstall(home, ["--skills", "codex"]);
    assert.equal(codex.status, 0);
    assert.equal(codex.stdout, expectedOutput({ target: "codex", installed: skills.agents }));
    assertInstalledCopy(skills.agents);

    fs.mkdirSync(path.join(home, ".claude"));
    const claude = runInstall(home, ["--skills", "claude"]);
    assert.equal(claude.status, 0);
    assert.equal(claude.stdout, expectedOutput({ target: "claude", installed: skills.claude, removed: [skills.agents] }));
    assertMissing(skills.agents);
  } finally {
    cleanup(home);
  }
});

test("agents keeps its Claude link when the Codex skills folder links to the Claude skills folder", () => {
  const home = temporaryDirectory();
  const skills = skillPaths(home);
  writeFile(path.join(skills.claude, "SKILL.md"), "claude copy\n");
  fs.mkdirSync(path.join(home, ".codex"));
  fs.symlinkSync(path.dirname(skills.claude), path.dirname(skills.codex), "dir");

  try {
    for (let run = 0; run < 2; run += 1) {
      const result = runInstall(home, ["--skills", "agents"]);
      assert.equal(result.status, 0);
      assert.equal(result.stdout, expectedOutput({ target: "agents", installed: skills.agents, linked: skills.claude }));
      assertInstalledCopy(skills.agents);
      assertLink(skills.claude, skills.agents);
    }
  } finally {
    cleanup(home);
  }
});

test("refuses symlinked ~/.agents and Claude skills folders before writing", () => {
  const home = temporaryDirectory();
  const outside = temporaryDirectory("t3-thread-outside-");
  const skills = skillPaths(home);

  try {
    fs.mkdirSync(path.join(home, ".agents"));
    fs.symlinkSync(outside, path.dirname(skills.agents), "dir");
    const agents = runInstall(home, ["--skills", "codex"]);
    assert.equal(agents.status, 3);
    assert.equal(parseError(agents).details.reason, "symlink");
    assert.equal(parseError(agents).details.path, path.dirname(skills.agents));
    fs.rmSync(path.join(home, ".agents"), { recursive: true });

    fs.mkdirSync(path.join(home, ".claude"));
    fs.symlinkSync(outside, path.dirname(skills.claude), "dir");
    for (const target of ["claude", "agents"]) {
      const result = runInstall(home, ["--skills", target]);
      assert.equal(result.status, 3);
      assert.equal(parseError(result).details.reason, "symlink");
      assert.equal(parseError(result).details.path, path.dirname(skills.claude));
    }

    // codex only removes from the Claude skills folder, which is still refused through a link
    writeFile(path.join(outside, "t3-thread", "SKILL.md"), "outside copy\n");
    const codex = runInstall(home, ["--skills", "codex"]);
    assert.equal(codex.status, 3);
    assert.equal(parseError(codex).details.path, path.dirname(skills.claude));
    assert.equal(fs.readFileSync(path.join(outside, "t3-thread", "SKILL.md"), "utf8"), "outside copy\n");
    assertMissing(path.join(home, ".agents"));
  } finally {
    cleanup(home);
    cleanup(outside);
  }
});

test("install requires exactly one target and prints usage otherwise", () => {
  const home = temporaryDirectory();
  const cases = [
    [],
    ["--skills"],
    ["--skills", "both"],
    ["--skills", "agents", "claude"],
    ["--skills", "agents", "--skills", "codex"],
    ["--skills", "claude", "--overwrite"],
    ["--skills", "codex", "--backup"],
  ];

  try {
    for (const args of cases) {
      const result = runInstall(home, args);
      assert.equal(result.status, 3, args.join(" "));
      assert.equal(result.stdout, "");
      const error = parseError(result);
      assert.equal(error.code, "INVALID_ARGUMENTS");
      assert.equal(error.message, `install requires exactly one target. Usage: ${USAGE}`);
      assert.deepEqual(error.details.args, args);
    }
    assert.deepEqual(fs.readdirSync(home), []);
  } finally {
    cleanup(home);
  }
});

test("help lists the install targets and says agents covers Claude Code and Codex", () => {
  const home = temporaryDirectory();
  try {
    const result = runCli(home, ["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /install --skills <agents\|claude\|codex>/u);
    assert.match(result.stdout, /agents {17}Both Claude Code and Codex/u);
    assert.doesNotMatch(result.stdout, /--overwrite|--backup/u);
  } finally {
    cleanup(home);
  }
});

test("schema command emits bundled schemas without T3 storage", () => {
  for (const name of BUNDLED_SCHEMAS) {
    const home = temporaryDirectory("t3-thread-schema-home-");
    try {
      const result = runCli(home, ["schema", name]);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
      assert.deepEqual(JSON.parse(result.stdout), readBundledSchema(name));
      assert.equal(result.stdout, formatBundledSchema(name));
    } finally {
      cleanup(home);
    }
  }
});
