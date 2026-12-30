import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const accounts = fileURLToPath(new URL(".", import.meta.url));
const testStages = [
  "0022_trial-budget.sql",
  "0023_beta-capacity.sql",
  "0024_usage-guard.sql",
  "0025_guest-retention.sql",
  "0026_beta-release.sql",
  "0027_resume-receipts.sql",
];

export function loadMigrations(directory = accounts) {
  const manifest = join(directory, "migrations.txt");
  if (!lstatSync(manifest).isFile()) throw new Error("Invalid migration manifest");
  const text = readFileSync(manifest, "utf8");
  if (!text.endsWith("\n")) throw new Error("Invalid migration manifest bytes");
  const names = text.slice(0, -1).split("\n");
  if (names.length !== 27 || names.slice(21).join("\n") !== testStages.join("\n")) {
    throw new Error("Expected 21 local and 6 ordered test migrations");
  }

  const sources = new Set<string>();
  for (const [index, name] of names.entries()) {
    if (
      !/^[0-9]{4}_[a-z][a-z0-9]*(-[a-z0-9]+)*\.sql$/.test(name) ||
      Number(name.slice(0, 4)) !== index + 1 ||
      sources.has(name.slice(5))
    ) {
      throw new Error(`Invalid migration at line ${index + 1}`);
    }
    sources.add(name.slice(5));
  }
  for (const source of readdirSync(directory)) {
    if (source.endsWith(".sql") && !sources.has(source)) {
      throw new Error(`Unlisted migration: ${source}`);
    }
  }
  return names.map((name) => {
    const path = join(directory, name.slice(5));
    if (!lstatSync(path).isFile()) throw new Error(`Invalid migration file: ${name}`);
    return { name, sql: readFileSync(path) };
  });
}

export function stageMigrations(output: string, directory = accounts) {
  for (const { name, sql } of loadMigrations(directory).slice(0, 21)) {
    writeFileSync(join(output, name), sql);
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Expected a migration output directory");
  stageMigrations(process.argv[2]);
}
