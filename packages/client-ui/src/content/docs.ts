/** Typed documentation records backing the public docs portal.
 *  Distilled from docs/mod-schema-reference.md, docs/asset-contract.md,
 *  docs/source-imports.md and docs/replay.md. No executable code here. */

export type DocCodeExample = {
  label: string;
  language: string;
  code: string;
};

export type DocSection = {
  heading: string;
  body: string;
};

export type DocPage = {
  slug: string;
  navLabel: string;
  eyebrow: string;
  heading: string;
  lede: string;
  toc: string[];
  sections: DocSection[];
  codeExamples: DocCodeExample[];
};

export const DOC_PAGES: DocPage[] = [
  {
    slug: "getting-started",
    navLabel: "Começando",
    eyebrow: "COMEÇANDO · 01",
    heading: "Seu primeiro pack em cinco minutos.",
    lede: "ABU separa o motor da coleção. Você escolhe os dados; o universo mantém as partidas verificáveis.",
    toc: ["O fluxo essencial", "Onde jogar", "Próximos passos"],
    sections: [
      {
        heading: "O fluxo essencial",
        body: "Escolha uma coleção, monte seu campo e compartilhe o replay. Um pack é apenas um conjunto de arquivos JSON e imagens; o Workshop valida tudo antes de importar.",
      },
      {
        heading: "Onde jogar",
        body: "O client roda local-first no navegador em /app. A partida rápida usa a coleção ativa; o lobby configura uma partida de treino local com bots e seed determinística.",
      },
      {
        heading: "Próximos passos",
        body: "Leia o formato de dados para entender manifest, unidades e traços, ou abra o Workshop para importar seu primeiro ZIP.",
      },
    ],
    codeExamples: [
      {
        label: "Abrir o client local",
        language: "bash",
        code: "corepack pnpm dev",
      },
    ],
  },
  {
    slug: "mod-schema",
    navLabel: "Schema do mod",
    eyebrow: "FORMATO · 02",
    heading: "Schema do mod: manifest, unidades e traços.",
    lede: "Packs são declarativos. O motor nunca executa JavaScript vindo de uma coleção; o bundle é normalizado, validado e recebe um hash antes de entrar na partida.",
    toc: ["Contrato mínimo", "Exemplo de manifest", "Validação e hash"],
    sections: [
      {
        heading: "Contrato mínimo",
        body: "Cada entidade tem um identificador estável. Unidades referenciam habilidades por ability_id; traços agrupam unidades por sinergia. Campos desconhecidos são rejeitados pelo validador.",
      },
      {
        heading: "Exemplo de manifest",
        body: "O manifest identifica a coleção. Unidades, traços e habilidades ficam nas pastas de dados do pack; a versão da API deve ser 1.0.0 para este motor.",
      },
      {
        heading: "Validação e hash",
        body: "O loader valida schema e limites, depois calcula o modHash semântico do JSON normalizado. Replays e partidas referenciam esse hash, nunca um nome.",
      },
    ],
    codeExamples: [
      {
        label: "manifest.json",
        language: "json",
        code: '{\n  "id": "minha-colecao",\n  "name": "Minha Coleção",\n  "version": "1.0.0",\n  "api_version": "1.0.0"\n}',
      },
      {
        label: "Validar uma coleção",
        language: "bash",
        code: "corepack pnpm validate-mod",
      },
    ],
  },
  {
    slug: "assets",
    navLabel: "Assets",
    eyebrow: "ARTE · 03",
    heading: "Assets: arte opcional, contrato explícito.",
    lede: "Packs com imagens viajam como ZIP. O bundle JSON estático rejeita arquivos que não representa; cartas sem arte usam um fallback procedural estável.",
    toc: ["Onde vivem os assets", "Contrato do bundle estático", "Fallback procedural"],
    sections: [
      {
        heading: "Onde vivem os assets",
        body: "Imagens ficam em assets/ dentro do ZIP e são preservadas com hash no mapa completo de arquivos. O loader registra tanto o modHash semântico quanto o contentHash do arquivo.",
      },
      {
        heading: "Contrato do bundle estático",
        body: "O reference-mod.json gerado rejeita todo arquivo-fonte que não consegue representar, incluindo assets. Packs com arte devem ser distribuídos como ZIP.",
      },
      {
        heading: "Fallback procedural",
        body: "Quando o contrato de arte não resolve uma imagem, a carta usa uma variante procedural derivada do id da unidade. O jogo nunca quebra por falta de arte.",
      },
    ],
    codeExamples: [
      {
        label: "Regenerar bundle e relatório",
        language: "bash",
        code: "corepack pnpm bundle-mod",
      },
    ],
  },
  {
    slug: "import",
    navLabel: "Importação",
    eyebrow: "WORKSHOP · 04",
    heading: "Importe. Valide. Jogue.",
    lede: "Arraste um ZIP ou cole uma URL. O fluxo mostra o que foi aceito, o que precisa de ajuste e qual versão da API foi usada.",
    toc: ["Fontes suportadas", "Checklist de publicação", "Erros comuns"],
    sections: [
      {
        heading: "Fontes suportadas",
        body: "Arquivo ZIP local ou URL pública. Ambos passam pela mesma validação de schema, limites e hash antes de entrar na biblioteca.",
      },
      {
        heading: "Checklist de publicação",
        body: "IDs únicos e legíveis, habilidades dentro do contrato, créditos e licença da arte. Exporte pelo Workshop apenas bundles que passam no validador.",
      },
      {
        heading: "Erros comuns",
        body: "Falhas de rede ao buscar URL, ZIP acima de 25 MB e api_version incompatível. Cada erro aparece ao lado do campo responsável com ação de retry.",
      },
    ],
    codeExamples: [
      {
        label: "Validar antes de publicar",
        language: "bash",
        code: "corepack pnpm check:bundle",
      },
    ],
  },
  {
    slug: "replays",
    navLabel: "Replays determinísticos",
    eyebrow: "INTEGRIDADE · 05",
    heading: "Uma partida que qualquer amigo confere.",
    lede: "O replay guarda comandos, seed, hash da coleção e versão do motor. Resultado igual é parte do produto, não um detalhe técnico.",
    toc: ["Envelope do replay", "Exemplo", "Limites"],
    sections: [
      {
        heading: "Envelope do replay",
        body: "schema_version 1 exige final_state_hash. engine_version deve ser exata, api_version deve ser 1.0.0 e seed é uma string u64 decimal que inicializa o RNG determinístico.",
      },
      {
        heading: "Exemplo",
        body: "Exporte com Replay::to_json e importe apenas por from_json/import_json, o único caminho limitado e validado. A execução usa run_replay_with_mod_hash com o hash esperado.",
      },
      {
        heading: "Limites",
        body: "JSON de replay limitado a 1 MiB, 4096 comandos e 16 KiB por comando serializado, aplicados no Rust e no client antes do parse.",
      },
    ],
    codeExamples: [
      {
        label: "replay.json",
        language: "json",
        code: '{\n  "schema_version": 1,\n  "mod_hash": "sha256-of-validated-pack",\n  "engine_version": "0.1.0",\n  "api_version": "1.0.0",\n  "seed": "42",\n  "commands": [\n    { "player_id": 0, "command": { "type": "end_shop_phase" } }\n  ],\n  "final_state_hash": "2765847108397166415"\n}',
      },
    ],
  },
];

/** Find a docs record by slug. Returns null for unknown slugs. */
export function getDocPage(slug: string | undefined): DocPage | null {
  if (!slug) return DOC_PAGES[0] ?? null;
  return DOC_PAGES.find((page) => page.slug === slug) ?? null;
}

/** Sidebar entries in reading order. */
export function listDocPages(): Array<Pick<DocPage, "slug" | "navLabel">> {
  return DOC_PAGES.map((page) => ({ slug: page.slug, navLabel: page.navLabel }));
}
