export type DiagnosticSeverity = "error" | "warning";
export type Diagnostic = {
  code: string;
  path: string;
  severity: DiagnosticSeverity;
  message: string;
  remediation: string;
};

const RULES: Array<[RegExp, string, string]> = [
  [/DirectoryNotFound/i, "DIRECTORY_NOT_FOUND", "Escolha uma pasta de mod existente."],
  [/NotADirectory/i, "NOT_A_DIRECTORY", "Informe o diretório raiz do mod."],
  [/UnsafePackPath/i, "UNSAFE_PACK_PATH", "Use caminhos relativos normalizados dentro do mod."],
  [/InvalidJson/i, "INVALID_JSON", "Corrija o JSON indicado e valide novamente."],
  [/InvalidManifest/i, "INVALID_MANIFEST", "Compare manifest.json com o schema de manifest."],
  [/InvalidUnit/i, "INVALID_UNIT", "Corrija a unidade indicada conforme o schema."],
  [/InvalidTrait/i, "INVALID_TRAIT", "Corrija a trait indicada conforme o schema."],
  [/InvalidAbility/i, "INVALID_ABILITY", "Corrija a habilidade indicada conforme o schema."],
  [/HashMismatch/i, "HASH_MISMATCH", "Recalcule o hash ou carregue o bundle correspondente."],
  [/TooMany|TooLarge|PackTooLarge|AssetTooLarge/i, "RESOURCE_LIMIT", "Reduza o tamanho, a quantidade ou os assets do mod."],
];

function inferPath(message: string): string {
  const match = message.match(/(?:Invalid(?:Json|Unit|Trait|Ability)|UnsafePackPath)\s+([^:;]+)/i);
  return match?.[1]?.trim() || "/";
}

export function diagnose(message: string): Diagnostic {
  const [rule] = RULES.filter(([pattern]) => pattern.test(message));
  return {
    code: rule?.[1] ?? "VALIDATION_FAILED",
    path: inferPath(message),
    severity: "error",
    message,
    remediation: rule?.[2] ?? "Revise o mod conforme docs/mod-schema-reference.md e tente novamente.",
  };
}

export function formatDiagnostic(diagnostic: Diagnostic, json = false): string {
  return json ? JSON.stringify(diagnostic) : `[${diagnostic.code}] ${diagnostic.path}: ${diagnostic.message}\n  -> ${diagnostic.remediation}`;
}
