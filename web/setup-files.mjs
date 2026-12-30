// Files under public/setup are what an agent downloads to set itself up. A guide's message names each file's
// hash so the agent can tell it got that file; reading it here keeps the two from drifting apart.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const id = "virtual:setup-files";
const dir = fileURLToPath(new URL("./public/setup/", import.meta.url));

/** @returns {import("vite").Plugin} */
export function setupFiles() {
  return {
    name: "setup-files",
    resolveId: (/** @type {string} */ source) => (source === id ? "\0" + id : null),
    /** @this {{ addWatchFile(file: string): void }} @param {string} source */
    load(source) {
      if (source !== "\0" + id) return null;
      const hashes = Object.fromEntries(readdirSync(dir).map((name) => {
        this.addWatchFile(dir + name);
        return [name, createHash("sha256").update(readFileSync(dir + name)).digest("hex")];
      }));
      return `export default ${JSON.stringify(hashes)};`;
    },
  };
}
