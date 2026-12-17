import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import standaloneCode from "ajv/dist/standalone/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const schemaDir = path.join(root, "packages", "plugin-schema", "schemas");
const outputPath = path.join(root, "packages", "plugin-loader", "src", "validators.generated.js");
const declarationPath = path.join(root, "packages", "plugin-loader", "src", "validators.generated.d.ts");
const declarations = `import type { ErrorObject } from "ajv";\n\nexport type GeneratedValidator = ((data: unknown) => boolean) & {\n  errors?: ErrorObject[] | null;\n};\n\nexport declare const validateAbilityFn: GeneratedValidator;\nexport declare const validateManifestFn: GeneratedValidator;\nexport declare const validateTraitFn: GeneratedValidator;\nexport declare const validateUnitFn: GeneratedValidator;\n`;

function readSchema(name) {
  return JSON.parse(fs.readFileSync(path.join(schemaDir, name), "utf8"));
}

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  validateSchema: false,
  code: { esm: true, source: true },
});
addFormats(ajv);

const schemas = {
  validateAbilityFn: readSchema("ability.schema.json"),
  validateManifestFn: readSchema("manifest.schema.json"),
  validateTraitFn: readSchema("trait.schema.json"),
  validateUnitFn: readSchema("unit.schema.json"),
};
for (const schema of Object.values(schemas)) ajv.addSchema(schema);

const standalone = standaloneCode(
  ajv,
  Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, schema.$id])),
).replace(
  /const (\w+) = require\("ajv\/dist\/runtime\/ucs2length"\)\.default;/,
  "const $1 = (value) => Array.from(value).length;",
);
const runtimeImports = new Map();
const generated = standalone
  .replace(/require\("([^"]+)"\)/g, (_match, specifier) => {
    if (!runtimeImports.has(specifier)) {
      runtimeImports.set(specifier, `ajvRuntime${runtimeImports.size}`);
    }
    return runtimeImports.get(specifier);
  })
  .replace(
    /^"use strict";/,
    `"use strict";\n${[...runtimeImports]
      .map(([specifier, name]) => `import ${name} from ${JSON.stringify(`${specifier}.js`)};`)
      .join("\n")}`,
  );

if (/\bnew\s+Function\s*\(|\beval\s*\(|\brequire\s*\(/.test(generated)) {
  throw new Error("Standalone validators must not contain runtime code generation or CommonJS requires");
}

if (process.argv.includes("--check")) {
  const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
  const currentDeclarations = fs.existsSync(declarationPath)
    ? fs.readFileSync(declarationPath, "utf8")
    : "";
  if (current !== generated || currentDeclarations !== declarations) {
    console.error("Generated plugin validators are stale. Run `pnpm run generate:validators`.");
    process.exitCode = 1;
  }
} else {
  fs.writeFileSync(outputPath, generated);
  fs.writeFileSync(declarationPath, declarations);
  console.log("Generated CSP-safe plugin validators.");
}
