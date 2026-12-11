import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deepStrictEqual } from "node:assert/strict";
import { stores, submitFirefoxVersion, uploadPackages } from "./store-uploads.mjs";

const usage = [
  "Usage: node scripts/store-release.mjs build <tag> <new-output-dir>",
  "       node scripts/store-release.mjs upload <tag> <output-dir> [all|chrome|firefox|edge]",
  "       node scripts/store-release.mjs submit-firefox <tag> <upload-id>"
].join("\n");
const automationEnv = Object.fromEntries(
  ["HOME", "PATH", "TMPDIR", "SYSTEMROOT", "LANG"].map(key => [key, process.env[key]]).filter(([, value]) => value)
);
automationEnv.NO_UPDATE_NOTIFIER = "1";
automationEnv.GIT_NO_REPLACE_OBJECTS = "1";

function command(name, args, options = {}) {
  return execFileSync(name, args, { env: automationEnv, maxBuffer: 32 * 1024 * 1024, ...options });
}

function git(...args) {
  return command("git", args).toString().trim();
}

function requireThat(condition, explanation) {
  if (!condition) throw new Error(explanation);
}

function releaseCommit(tag) {
  const ref = `refs/tags/${tag}^{commit}`;
  let commit;
  try {
    commit = git("rev-parse", "--verify", ref);
    command("git", ["merge-base", "--is-ancestor", commit, "refs/remotes/origin/master"]);
  } catch (err) {
    if (err.code) throw err;
    throw new Error("Release tag must exist locally and point to a commit on origin/master. Fetch trusted refs first.");
  }
  return commit;
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

function checkPackage(archive, store, manifest, source) {
  const packaged = JSON.parse(command("unzip", ["-p", archive, "manifest.json"]));
  const expected = structuredClone(manifest);
  if (store === "firefox") {
    delete expected.background.service_worker;
    requireThat(expected.background.scripts?.length && expected.browser_specific_settings?.gecko?.id,
      "Firefox package must have background scripts and a Gecko ID");
  } else {
    delete expected.background.scripts;
    delete expected.page_action;
    requireThat(expected.background.service_worker, `${store} package must have a background service worker`);
  }
  deepStrictEqual(packaged, expected, `Unexpected ${store} package manifest`);
  const files = command("unzip", ["-Z1", archive]).toString().trim().split("\n");
  const locales = readdirSync(join(source, "extension", "_locales"), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => `_locales/${entry.name}/messages.json`).sort();
  deepStrictEqual(files.filter(file => /^_locales\/[^/]+\/messages\.json$/.test(file)).sort(), locales,
    `Unexpected ${store} locale catalogs`);
  for (const file of locales) {
    deepStrictEqual(command("unzip", ["-p", archive, file]), readFileSync(join(source, "extension", file)),
      `Unexpected contents in ${store} ${file}`);
  }
}

function build(tag, commit, output) {
  const tmp = mkdtempSync(join(tmpdir(), "reading-lists-release-"));
  try {
    const source = join(tmp, "source");
    const checkout = join(tmp, "source.tar");
    mkdirSync(source);
    command("git", ["archive", "--format=tar", `--output=${checkout}`, commit]);
    command("tar", ["-xf", checkout, "-C", source]);
    const manifest = readJson(join(source, "extension", "manifest.json"));
    requireThat(manifest.version === tag && readJson(join(source, "package.json")).version === tag,
      "Release tag does not match the versions in the tagged manifest and package.json");
    command("npm", ["test"], { cwd: source, stdio: "inherit" });
    command("bash", ["zip-extension.sh"], { cwd: source, stdio: "inherit" });

    const packages = {};
    const archives = readdirSync(join(source, "dist"));
    for (const store of stores) {
      const matches = archives.filter(name => name.endsWith(`_${store}_${tag}.zip`));
      requireThat(matches.length === 1, `Expected exactly one ${store} ZIP for ${tag}`);
      const [filename] = matches;
      const archive = join(source, "dist", filename);
      checkPackage(archive, store, manifest, source);
      packages[store] = { filename, sha256: sha256(readFileSync(archive)), archive };
    }

    const firefox = join(tmp, "firefox");
    mkdirSync(firefox);
    command("unzip", ["-q", packages.firefox.archive, "-d", firefox]);
    const lint = JSON.parse(command("web-ext", ["lint", "--source-dir", firefox, "--output", "json"]));
    requireThat(lint.summary.errors === 0, "Firefox lint found errors");
    const warnings = lint.warnings.map(warning => warning.code);
    if (warnings.length > 0) console.log("Firefox lint warnings:", warnings.join(", "));

    mkdirSync(output);
    for (const { filename, archive } of Object.values(packages)) copyFileSync(archive, join(output, filename));
    const receipt = {
      tag, commit, warnings,
      packages: Object.fromEntries(stores.map(store => {
        const { filename, sha256 } = packages[store];
        return [store, { filename, sha256 }];
      }))
    };
    writeFileSync(join(output, "release.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify(receipt, null, 2));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function upload(tag, commit, output, selectedStores) {
  const receipt = readJson(join(output, "release.json"));
  requireThat(receipt.tag === tag && receipt.commit === commit, "Build receipt does not match the release tag");
  const uploads = selectedStores.map(store => {
    const entry = receipt.packages?.[store];
    const filename = entry?.filename;
    // Accept the short filenames used by earlier build receipts.
    requireThat(typeof filename === "string" && !/[/\\\x00-\x1f]/.test(filename) &&
      (filename.endsWith(`_${store}_${tag}.zip`) || filename === `reading-lists-${store}-${tag}.zip`),
    `Invalid ${store} ZIP filename in the build receipt`);
    const file = readFileSync(join(output, filename));
    const hash = sha256(file);
    requireThat(entry.sha256 === hash,
      `The ${store} ZIP does not match the build receipt`);
    return { store, filename, file, hash };
  });
  const ok = await uploadPackages(uploads, tag, summary => console.log(JSON.stringify(summary)));
  if (!ok) process.exitCode = 1;
}

try {
  const [action, tag, target, selection, ...extra] = process.argv.slice(2);
  requireThat(["build", "upload", "submit-firefox"].includes(action) &&
    /^\d+\.\d+\.\d+$/.test(tag) && target && !extra.length, usage);
  requireThat(selection === undefined || (action === "upload" && ["all", ...stores].includes(selection)), usage);
  const commit = releaseCommit(tag);
  if (action === "submit-firefox") {
    for (const path of ["extension/manifest.json", "package.json"]) {
      requireThat(JSON.parse(git("show", `${commit}:${path}`)).version === tag,
        "Release tag does not match the versions in the tagged manifest and package.json");
    }
    console.log(JSON.stringify(await submitFirefoxVersion({ uploadId: target, version: tag })));
  } else if (action === "build") {
    build(tag, commit, resolve(target));
  } else {
    await upload(tag, commit, resolve(target), selection && selection !== "all" ? [selection] : stores);
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
