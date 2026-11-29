// The build inlines the JSON, so built files carry the version they were built from.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import manifest from "../package.json" with { type: "json" };

export const VERSION: string = manifest.version;

/** Written by the build beside the files it built. */
export const BUILT_VERSION_FILE = "version.json";

/**
 * The version of the daemon a build in `dist` starts. A source checkout can be ahead of its build,
 * and a bridge that announced its own version there would retire a daemon nothing newer replaces.
 */
export function builtVersion(dist: string): string | undefined {
	try {
		const { version } = JSON.parse(readFileSync(join(dist, BUILT_VERSION_FILE), "utf8")) as {
			version?: unknown;
		};
		return typeof version === "string" ? version : undefined;
	} catch {
		return undefined;
	}
}
