import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";

// Each test file runs in its own process. Keep HOME outside tmpdir() because
// the private-data gate exempts temporary files from review.
const root = mkdtempSync(join(import.meta.dirname, ".fixtures-"));
const home = join(root, "home");
const temp = join(root, "tmp");
const previous = new Map<string, string | undefined>();

after(() => {
	for (const [key, value] of previous) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

mkdirSync(home);
mkdirSync(temp);
for (const [key, value] of Object.entries({
	HOME: home,
	USERPROFILE: home,
	TMPDIR: temp,
	TEMP: temp,
	TMP: temp,
})) {
	previous.set(key, process.env[key]);
	process.env[key] = value;
}
