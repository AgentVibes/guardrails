import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

// `[npm]` in .agentvibes/project.toml: what a package.json cannot say about the
// packages a repository releases. The registry address is a fact of the project,
// so it lives there and never in this public tool.

export class NpmConfigError extends Error {}

/** Goes into a Markdown link as it is, so no spaces or brackets. */
const Address = z.url({ protocol: /^https?$/ }).regex(/^[^\s()<>]+$/);

const LinkFields = {
  /** The documentation site, for the README and a catalog. */
  docs: Address.optional(),
  /** The page that shows the components live. */
  preview: Address.optional(),
};

const PackageSchema = z.strictObject({
  ...LinkFields,
  /** Where the package runs. Only a `node` package can be imported by plain Node. */
  runtime: z.enum(["node", "browser", "react-native"]).default("node"),
  status: z.enum(["experimental", "stable", "deprecated"]).optional(),
  /** One line for a catalog: when to take this package. */
  use_when: z.string().min(1).optional(),
  /** Rule → why this package breaks it on purpose. Leaks cannot be allowed here. */
  allow: z.record(z.string().regex(/^pack-/), z.string().min(1)).default({}),
});

const NpmSchema = z.strictObject({
  visibility: z.enum(["private", "public"]),
  registry: z.url().optional(),
  /** For every package that does not name its own. */
  ...LinkFields,
  packages: z.record(z.string(), PackageSchema).default({}),
});

export type NpmConfig = z.infer<typeof NpmSchema>;
export type PackageConfig = z.infer<typeof PackageSchema>;

/** The `[npm]` table, or undefined when the repository has none. */
export function readNpmConfig(root: string): NpmConfig | undefined {
  const path = join(root, ".agentvibes", "project.toml");
  if (!existsSync(path)) return undefined;
  let npm: unknown;
  try {
    npm = parseToml(readFileSync(path, "utf8")).npm;
  } catch (err) {
    throw new NpmConfigError(`${path} is not valid TOML: ${(err as Error).message.split("\n")[0]}`);
  }
  if (npm === undefined) return undefined;
  const parsed = NpmSchema.safeParse(npm);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new NpmConfigError(
      `${path}: [npm] ${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`,
    );
  }
  return parsed.data;
}

export function packageConfig(config: NpmConfig, name: string): PackageConfig {
  return config.packages[name] ?? PackageSchema.parse({});
}

export type PackageLinks = Pick<PackageConfig, "docs" | "preview">;

/** The package's own addresses, else those of the repository. */
export function packageLinks(config: NpmConfig, name: string): PackageLinks {
  const own = config.packages[name];
  return { docs: own?.docs ?? config.docs, preview: own?.preview ?? config.preview };
}
