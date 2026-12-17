# ABU — Auto Battler Universe · Product Design System

**Status:** direção visual aprovada para implementação incremental

**Data:** 2026-09-27
**Fonte de verdade:** este documento define a direção visual e de experiência do produto. `docs/brand-guidelines.md` define a governança de marca; `docs/design-system.md` define os contratos semânticos existentes.

## 1. Descoberta

ABU é o universo para criar, carregar e jogar coleções de auto-battler verificáveis. A coleção ativa fornece conteúdo; ABU mantém a marca, as regras e a navegação. Site, documentação, client, lobby, partida e replay compartilham a mesma linguagem visual.

### Público

- jogadores que querem experimentar coleções e jogar com amigos;
- autores que criam e compartilham packs data-only;
- pessoas técnicas que precisam validar schema, hash e replay;
- curiosos que chegam pela landing page e devem entender o produto em poucos segundos.

### Promessa

**Atravesse o portal. Monte seu universo.**

O produto promete controle, clareza e experimentação. Não promete conteúdo oficial, multiplayer completo ou espetáculo que ainda não existe.

### Palavras de personalidade

**Místico · curioso · preciso · acolhedor · legível**

Essência estética em três palavras: **observatório astral sereno**.

## 2. Direção estética

### Nexo Astral — Observatório Sereno

Uma base azul-noite legível, portal circular como assinatura e acentos arcanos em baixa dose. A interface mantém os sinais de estado claros e deixa o tabuleiro calmo para leitura. A direção combina superfícies sólidas com brilho pontual nas bordas das cenas.

### Assinatura

**A coleção mantém sua identidade própria:** packs podem fornecer seus retratos e símbolos, enquanto a navegação, as regras e os controles continuam claramente ABU. A transição da loja para o tabuleiro reforça a continuidade sem fazer a coleção substituir a marca do sistema.

### Regras de composição

- uma ação primária por estado;
- tabuleiro é o foco durante a partida;
- texto explica estado, ícones aceleram reconhecimento;
- log técnico é progressivo, nunca protagonista por padrão;
- informação secundária fica em drawer, tooltip ou painel contextual;
- uma superfície não recebe borda, glow e sombra forte ao mesmo tempo;
- cards existem para representar entidades, não para embrulhar cada frase;
- deixar espaço vazio é parte da hierarquia.

## 3. Sistema visual

### Tipografia

- Display: Sora, em títulos e estados hero; interface: Outfit, em navegação, instruções e controles; dados técnicos usam a pilha monoespaçada local.
- Outfit e Sora são servidas localmente de `public/fonts/`, com `font-display: swap` e licenças OFL 1.1 registradas em `LICENSES.md`.
- Corpo padrão: 16px; metadados: pelo menos 14px; labels técnicas: pelo menos 12px; line-height: 1.45–1.65.
- Escala: 12 / 14 / 16 / 20 / 28 / 40px.
- Labels não usam caixa alta por padrão; small caps ficam reservadas a metadados.
- Números de economia, HP, custo, nível e progresso usam `font-variant-numeric: tabular-nums`.

### Cor

O produto usa superfícies azul-noite. Azul marca ação, seleção e foco; violeta aparece como acento; verde, dourado e vermelho mantêm papéis semânticos.

| Token | Valor de referência | Uso |
| --- | --- | --- |
| `--abu-void` | `#070d1f` | página e palco |
| `--abu-night` | `#0d1933` | painéis |
| `--abu-horizon` | `#14264a` | superfícies elevadas |
| `--abu-ink` | `#f3f7ff` | texto principal |
| `--abu-mist` | `#b7c7e2` | texto secundário |
| `--abu-portal` | `#78d1ff` | ação, seleção e foco |
| `--abu-violet` | `#a69bff` | acento arcano pontual |
| `--abu-life` | `#5dd8a4` | vida, cura e sucesso |
| `--abu-gold` | `#f6cb73` | economia e avisos |
| `--abu-danger` | `#ff8194` | dano, exclusão e erro |

Azul permanece dominante. Gradientes e brilho descrevem o portal e eventos, não cobrem conteúdo em repouso; ouro fica limitado aos recursos da partida.

Os tokens vivem em `packages/client-ui/src/styles/product.css`; os aliases antigos permanecem durante a migração. `motion.css` define estados; `icons.css` define tamanhos. O registro de ícones em `src/app/icons.ts` inclui o glifo portal.

### Forma e elevação

- raio de sistema: 12px para controles, 18px para cards, 24px para painéis hero;
- borda de entidade: 1px; foco portal: 3px com offset;
- sombra única, curta e azulada, apenas para elevação real;
- active/selected usa contorno portal e mudança de posição, não apenas cor;
- superfícies de painel diferenciam-se por luminosidade, não por contorno em todos os lados.

### Ícones

- SVG inline ou conjunto próprio, sem emojis;
- grid de 24px, stroke de 1.75–2px, cantos consistentes;
- sempre combinar ícone com texto ou valor quando o significado for importante;
- ícones de estado: ouro, vida, nível, escudo, dano, cura, mana, loja, coleção, replay, configurações, importar e validar;
- ícone nunca é a única diferença entre sucesso e erro.

## 4. Hierarquia de telas

### Site público

| Rota | Papel | CTA primário |
| --- | --- | --- |
| `/` | apresentar o sistema | Jogar agora |
| `/app/collections` | mostrar packs instalados e possibilidades locais | Explorar coleções |
| `/docs` | entrada técnica | Começar a criar |
| `/docs/*` | referência navegável | Validar este pack |

### Client

| Rota | Papel |
| --- | --- |
| `/app` | home, continuar ou escolher atividade |
| `/app/onboarding` | configurar perfil, pack e acessibilidade |
| `/app/play` | escolher modo e coleção |
| `/app/collections` | biblioteca instalada |
| `/app/collections/:id` | detalhe e ações do pack |
| `/app/workshop` | criar ou editar coleção |
| `/app/lobby` | configurar sala e jogadores |
| `/app/match/:id` | partida |
| `/app/replays` | histórico e reprodução |
| `/app/profile` | identidade local e preferências sociais |
| `/app/settings` | acessibilidade, controles, áudio e dados |

### Navegação persistente

Desktop: rail lateral compacto com ícone + label quando expandido, perfil e status offline no rodapé.  
Mobile: barra inferior com Início, Jogar, Coleções, Workshop e Perfil. Configurações ficam no perfil.

## 5. Estrutura da partida

### Planejamento

1. fase/rodada e ação recomendada;
2. tabuleiro;
3. loja;
4. economia e progresso;
5. traits resumidas;
6. lobby/rival;
7. detalhes avançados sob demanda.

O tutorial aparece como um banner contextual de uma linha e pode ser expandido. O carregador de pack não aparece sobre a partida; ele pertence à seleção de coleção ou a um drawer acionado pelo usuário.

### Combate

1. tabuleiro e unidades em foco;
2. evento atual com atacante, alvo e efeito;
3. timeline curta;
4. controles de pausa, velocidade e resultado;
5. log completo fechado por padrão;
6. painel detalhado ao selecionar uma unidade.

O combate deve comunicar por movimento, números e formas. O texto é a confirmação acessível, não o espetáculo principal.

### Resultado

Uma tela dedicada mostra vencedor, dano recebido, sobreviventes, traits ativadas, replay validado e ações de jogar novamente, rever replay ou voltar ao client.

## 6. Componentes e estados

Todo componente interativo deve definir: default, hover, pressed, focus-visible, disabled, loading, erro, selecionado e sucesso/perigo quando aplicável.

Componentes prioritários:

- `AppShell`, `PrimaryNav`, `ProfileMenu`, `OfflineBadge`;
- `PackCard`, `PackSpine`, `UnitCard`, `TraitRow`, `AbilityBadge`;
- `StatPill`, `GoldDisplay`, `HealthMeter`, `ProgressTrack`;
- `Board`, `BoardCell`, `Bench`, `ShopRow`;
- `CombatBanner`, `CombatTimeline`, `CombatEvent`, `CombatDetailDrawer`;
- `EmptyState`, `SkeletonState`, `InlineError`, `Toast`, `ConfirmAction`;
- `ImportDropzone`, `ValidationSummary`, `JsonExample`, `FilterBar`.

Botões devem ser ranqueados por importância: primário, secundário, terciário e destrutivo. Não usar uma cor diferente para cada botão semântico.

## 7. Motion

Tokens:

- feedback: 120ms;
- interação: 180ms;
- painel: 260ms;
- mudança de fase: 420ms;
- combate/cast: 360–520ms;
- easing: `cubic-bezier(0.2, 0, 0, 1)`.

Regras:

- animar somente `transform`, `opacity`, `filter` leve e propriedades de cor;
- compra: carta eleva, moeda responde e contador atualiza;
- posicionamento: célula acende e unidade faz um arco curto até o destino;
- dano: número sobe e alvo recebe impacto breve;
- cura: número sobe em verde e barra responde;
- escudo: halo cyan curto, sem loop;
- mudança de rota: View Transition API quando disponível, fallback simples quando não;
- entrada de listas em stagger total abaixo de 400ms;
- `prefers-reduced-motion` remove loops e deslocamentos, mas mantém mudança de estado textual e visual.

## 8. Dados e arquitetura de produto

O motor Rust/Wasm permanece agnóstico à interface. O bundle data-only continua separado do sistema. A camada de produto adiciona apenas navegação, persistência local e composição de telas.

Entidades locais:

- `Profile`: id, displayName, avatarSeed, createdAt;
- `AppSettings`: language, scale, contrast, reducedMotion, audio;
- `CollectionRecord`: modHash, manifest, source, installedAt, favorite;
- `RecentMatch`: id, modHash, phase, result, updatedAt;
- `ReplayRecord`: id, modHash, finalHash, createdAt, payload;
- `LobbyDraft`: mode, modHash, roomCode, players;
- `AppRoute`: rota tipada e parâmetros.

Persistência inicial: `localStorage` versionado, validado e tolerante a corrupção. Não introduzir backend multiplayer antes de o fluxo local estar sólido.

## 9. Acessibilidade e qualidade

- WCAG 2.2 AA como referência;
- foco visível e não obstruído;
- alvos interativos de pelo menos 44px no jogo;
- contraste mínimo para texto essencial;
- nenhum estado comunicado apenas por cor;
- teclado completo para navegação, seleção e posicionamento;
- escala de interface e alto contraste configuráveis;
- labels sem abreviações opacas;
- live regions para resultado, erro e evento atual;
- sem flash repetitivo ou loops que não informam;
- testes em 375, 390, 768, 1024, 1280 e 1440px;
- screenshots de cada rota e de planejamento, combate, resultado, loading, empty e erro.

## Task 10 token and state contract

Outfit é a família de interface e Sora é a família de display. Seus arquivos
variáveis locais e licenças OFL ficam em `packages/client-ui/public/fonts/`.
Dados técnicos usam uma pilha monoespaçada local.

The CSS contract is three layers: primitive values (`--primitive-*`), semantic
intent (`--surface-*`, `--content-*`, `--accent-*`, `--border-*`), then
component decisions (`--button-*`, `--card-*`, `--target-*`). Components do
not introduce duplicate hex, duration, spacing, or radius literals.

The default body size is 16px, metadata is at least 14px, technical labels are
at least 12px, and line-height stays between 1.45 and 1.65. Shared button,
link, input, select, checkbox, card, board-cell, toast, dialog, and dropzone
contracts define default, hover, pressed, focus-visible, disabled, loading,
selected, error, and success states.

Contrast is checked deterministically: normal text >=4.5:1, large text >=3:1,
and component/focus indicators >=3:1.

## 10. Anti-slop audit

Não usar:

- dashboard único fingindo ser client;
- borda e glow em todos os elementos;
- log textual permanente como combate;
- iniciais como substituto definitivo de arte;
- texto todo em caixa alta;
- cinco cards idênticos sem prioridade;
- modal para cada ação simples;
- gradiente roxo/azul de IA;
- emojis como ícones;
- animação constante sem função;
- landing genérica com hero e três cards sem demonstração real.

## 11. Critério de pronto visual

Uma pessoa nova deve conseguir responder, sem ler documentação externa:

1. onde estou;
2. qual é a próxima decisão;
3. o que está acontecendo na partida;
4. onde encontro minhas coleções;
5. como crio ou importo um pack;
6. como revejo uma partida;
7. como altero acessibilidade e configurações.

Se a captura de tela parecer um painel de debug, a entrega falhou, mesmo que os testes funcionais passem.
