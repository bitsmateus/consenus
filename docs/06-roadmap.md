# Roadmap de desenvolvimento — Etapa 1

Prazo contratual: 15 a 20 dias corridos da assinatura.

## Sprint 0 — Fundação (dias 1 a 2) — CONCLUÍDA

- [x] Projeto Next.js, Prisma, Tailwind e shadcn/ui configurados
- [x] Docker com Postgres e MinIO subindo local
- [x] CI no GitHub Actions rodando lint, tipos e testes
- [x] Design system aplicado: cores, tipografia, componentes base
- [x] Migração inicial do banco
- [x] Login com e-mail e senha, papéis e sessão, com segundo fator obrigatório
      para ADMIN e OPERADOR
- [x] Produção provisionada e no ar pelo EasyPanel (23/08/2026), a partir dos
      roteiros de `infra/`
- [ ] Homologação em ambiente separado — confirmar com o cliente se haverá

**Demonstrável:** tela de login com a marca da Consensus One

## Sprint 1 — Cadastros (dias 3 a 6) — CONCLUÍDA

- [x] CRUD de pessoas com validação de CPF e CNPJ
- [x] Criação do ato com numeração automática
- [x] Vínculo de partes: solicitante, convidado e procuradores dos dois lados
- [x] Naturezas de procurador: advogado, escritório, consultoria e representante
- [x] Cálculo automático de D+30 e do prazo de 15 dias (ver docs/09, item 1)
- [x] Painel com listagem, busca por CPF/CNPJ/OAB e filtros por status
- [x] Filtro por procurador, com contagem por representante
- [x] Gestão de usuários e permissões
- [x] Linha do tempo do ato

**Demonstrável:** operador cadastra um ato completo — coberto de ponta a ponta
em `tests/e2e/cadastro-do-ato.spec.ts`, no navegador.

Fora do que foi entregue, de propósito:

- **Exclusão de pessoa não existe.** Pessoa vinculada a procedimento não pode
  sumir sem quebrar o histórico, e o sistema é de natureza probatória. Se o
  cliente precisar, o caminho é inativação, não exclusão — decisão dele.
- **O prazo da documentação é contado da criação do procedimento.** O docs/02
  diz "15 dias corridos da 1ª carta", e a carta é da Sprint 2; como ela é
  gerada ao concluir o cadastro, as datas coincidem hoje. Na emissão da carta,
  o prazo passa a ser recontado a partir do envio.

## Sprint 2 — Documentos e verificação (dias 7 a 10) — CONCLUÍDA

- [x] Motor de geração de PDF a partir de template HTML
- [x] Primeira carta convite com os dados do ato
- [x] Geração do código único e do QR Code
- [x] Página pública de verificação
- [x] Upload de documentos com hash e validação de tipo
- [x] Registro de envio e anexação do laudo de AR
- [x] Download por URL pré-assinada

As sete proteções obrigatórias da página de verificação (docs/03) estão
implementadas: limite de 10 consultas por minuto e 100 por hora por IP, tempo de
resposta constante, resposta idêntica para código inexistente e malformado,
nenhuma contagem exposta, sem autocompletar, alerta de varredura em
`LogAuditoria` e bloqueio após 20 consultas seguidas sem resultado.

Uma ressalva sobre a última: o bloqueio hoje é um período de espera, não um
desafio visual — não há CAPTCHA, porque isso exigiria serviço externo, que não
está no escopo. E o contador de consultas vive em memória: basta para o VPS
único de docs/07, mas precisa migrar para Redis ou banco no dia em que o app
rodar replicado, senão o limite passa a valer por réplica.

**➜ PRIMEIRA DEMONSTRAÇÃO AO CLIENTE — marco da 2ª parcela**

## Sprint 3 — Fluxo completo (dias 11 a 14) — CONCLUÍDA

- [x] Conferência da documentação e confirmação da data pelo operador
- [x] Segunda carta convite, bloqueada até a confirmação
- [x] Registro da sessão
- [x] Geração da ata (obrigatória) e do termo de acordo (opcional)
- [x] Anexação dos documentos assinados
- [x] Repositório do ato com todos os arquivos e comprovantes
- [x] Portal da parte, liberado após a sessão
- [x] Portal do procurador, com todos os representados e busca
- [x] Log de auditoria completo

**Demonstrável:** um ato do cadastro ao arquivamento — percorrido de ponta a
ponta no navegador, gerando os quatro documentos oficiais.

A conferência do passo 3 é item a item, sobre os cinco documentos que a
Carta-Convite exige, e é ela que trava a confirmação da data. A segunda carta
recusa ser expedida antes disso, no servidor, não só na tela. O encerramento
administrativo por falta de documentação está previsto no próprio modelo e foi
implementado junto.

## Sprint 4 — Homologação e entrega (dias 15 a 20)

- [x] Testes ponta a ponta cobrindo o fluxo inteiro
- [x] Testes de isolamento entre partes
- [x] Dados de demonstração para o treinamento
- [x] Entrega de código-fonte e documentação — ver `docs/11-entrega.md`
- [x] **Publicação em produção** — no ar pelo EasyPanel (23/08/2026)
- [ ] **Checklist pós-deploy executado** — `infra/checklist-pos-deploy.md`, hoje
      sem nenhum item marcado. É o que separa "está no ar" de "está entregue"
- [ ] **Backup automático configurado e restauração testada** — depende do VPS
- [ ] **Ajustes da homologação** — depende do retorno do cliente
- [ ] **Treinamento da equipe** — depende de agenda com o cliente

Os itens em aberto não são de desenvolvimento: exigem o servidor e o
cliente. Os roteiros estão prontos em `infra/` — endurecimento, variáveis,
crontab e checklist pós-deploy.

São 23 testes ponta a ponta, em dois arquivos: `fluxo-completo.spec.ts`
percorre os cinco passos até o arquivamento, e `isolamento.spec.ts` entra com
conta de Interessado e de Procurador e confere, pela porta da frente, o que cada
perfil enxerga e o que não enxerga. O CI passou a subir MinIO e rodar o seed,
sem os quais os dois arquivos não teriam como rodar.

**➜ ENTREGA DA ETAPA 1 — 3ª parcela e início da mensalidade**

## Correções pós-publicação

Ajustes feitos depois de o sistema subir, fora do escopo das sprints:

- **Menu do celular.** O menu lateral é `hidden md:flex` e não havia nada no
  lugar abaixo de 768px: quem entrava pelo telefone ficava sem navegação
  nenhuma. Pegava justamente o Interessado, que é quem consulta pelo celular.
- **Menu lateral fixo.** Rolava junto com a página, porque era filho flex de um
  container `min-h-screen` e esticava até a altura do conteúdo.
- **Equipe e Auditoria somem para o OPERADOR.** As duas páginas chamam
  `exigirAdmin()`; o menu as oferecia assim mesmo e o operador tomava erro ao
  clicar. A autorização já estava certa — era a interface que mentia.
- **`scripts/recuperar-admin.cjs`.** Redefine a senha e zera o segundo fator do
  administrador pelo console, para quando ninguém mais consegue entrar.
- **"Esqueci minha senha" e troca de senha pela Equipe (21/09/2026).** Decisão
  revista a pedido do cliente: antes o sistema não tinha nenhum dos dois, por
  achar que redefinição por e-mail seria a porta mais fraca. O desenho mantém a
  defesa: o link de e-mail (uso único, 60 minutos, só o hash no banco) troca a
  senha mas **nunca o segundo fator**, e o administrador troca a senha de
  qualquer conta menos a própria. Exige SMTP configurado; sem ele a tela avisa
  e o caminho passa a ser outro administrador, na tela de Equipe.
- **`PERMITIR_SEGUNDO_ADMIN`** no `criar-admin.cjs`, para criar administrador
  adicional pelo console quando a tela de Equipe está fora de alcance. A recusa
  continua sendo o padrão.
- **Documentos idênticos ao modelo do cliente (24/09/2026).** As cartas, a Ata e
  o Termo saíam com um timbrado redesenhado em texto — serifado, com filetes e
  caixa no link do Zoom, faixas com 5 mm de folha branca em volta. Passaram a usar
  as imagens do próprio papel timbrado (cabeçalho, rodapé, marca d'água e logotipo
  da carta), Calibri 10,5, texto corrido e o logotipo depois de "Atenciosamente".
  Só o QR Code e o código do rodapé são desenhados pelo sistema. As faixas ficam
  no corpo do HTML, e não no headerTemplate do Chromium, que não pinta os 5 mm
  junto à borda. O Dockerfile instala `font-carlito` (equivalente livre do
  Calibri): sem ela o PDF de produção sai em outra fonte e quebra diferente.
- **Agenda de sessões e Calendário (25/09/2026).** Sessão só em dia útil, das
  09:00 às 17:00 com o almoço (12:00–13:00) fechado, 20 minutos por sessão (10 minutos desde 19/11/2026, migração `sessao_de_10_minutos`) e
  nunca duas ao mesmo tempo. Feriados e pontos facultativos nacionais (mais o 9 de
  julho, de SP) são calculados em `src/lib/agenda.ts`, inclusive os que dependem
  da Páscoa; feriado municipal e recesso o administrador cadastra na tela
  Calendário. O horário, o almoço e a duração vivem em `ConfiguracaoSistema`
  (regra 12); `duracaoSessaoMinutos` passou de 90 para 20, que também é a
  duração prevista da reunião do Zoom. A escolha de vaga roda sob trava do
  Postgres (`pg_advisory_xact_lock`), para dois operadores não pegarem o mesmo
  horário. A regra vale na **confirmação da data** (passo 3) e ao alterar a
  agenda — só quando o horário muda, para procedimento antigo continuar editável.
  **Mudança de 14/10/2026:** na abertura a data reservada é só D+30, sem consultar
  a agenda, e não ocupa vaga; só sessão com data confirmada ocupa. Ao confirmar,
  se o D+30 não estiver livre (feriado, dia bloqueado, horário ou dia lotado), a
  sessão vai para a próxima vaga livre e a sala do Zoom é remarcada.
- **Limite de 15 sessões por dia (28/09/2026).** O cálculo do cliente ("por dia
  serão realizadas então 21 audiências e já agendamos 26") mostrou que sobrava
  vaga de horário além do que ele queria marcar. `maxSessoesPorDia` em
  `ConfiguracaoSistema` (padrão 15) limita o dia mesmo com horário livre — vale
  na confirmação da data e ao alterar a agenda, junto das demais regras.
  **Revogado em 08/12/2026** — ver o item seguinte.
- **Duas salas e sem limite diário (08/12/2026).** A câmara passou a ter dois
  ambientes, cada um com o seu conciliador: no mesmo horário cabem até duas
  sessões (`sessoesSimultaneas` em `ConfiguracaoSistema`, padrão 2), e o teto de
  15 por dia caiu — marca-se enquanto houver horário com sala livre (84 por dia
  na grade atual: 42 horários × 2 salas). Os horários andam de 10 em 10 minutos a
  partir da abertura (09:00, 09:10…); hora fora da grade é recusada. A coluna
  `maxSessoesPorDia` saiu na migração `duas_salas_sem_limite_diario`. O sistema
  **não** registra em qual sala/conciliador cada sessão cai — só controla a
  quantidade por horário.
- **Sub-perfis (correção, 25/09/2026).** As ações que nenhum sub-perfil lista
  (agenda, sessão, ata, termo, cancelamento, observação, laudo) só exigiam
  `exigirEquipe()` e passavam para qualquer operador; agora exigem
  `exigirAcessoCompleto()`, como o desenho previa.

## Etapa 2 — após a Etapa 1

Automação de envios, integrações via API com a plataforma de assinatura e com o
AR Digital, e agente de IA no WhatsApp e no site. Prazo definido depois de obter
a documentação técnica das APIs, conforme Cláusula 3ª, § 4º do contrato.

**Assinatura eletrônica — entregue.** O contrato diz "ForSign"; o fornecedor que
a câmara usa é a **D4Sign**, e é com ela que o sistema está integrado (decisão
de 20/08/2026, credenciais fornecidas pelo cliente). Alinhar o texto contratual
é pendência com o cliente. Detalhes em `docs/12-assinatura-eletronica.md`.

Dois pontos ainda dependem do cliente, não de desenvolvimento:
- **ampliar o limite de requisições da D4Sign**, hoje em 10 por hora — cerca de
  um procedimento por hora, o que trava o uso real;
- **integração com o AR Digital**, à espera de identificar o fornecedor atual.

**Assinado com comprovantes e gravação da sessão (16/12/2026).** A pedido do
cliente, fora do contrato:
- documento enviado pelo sistema à ZapSign volta também como **um PDF só**:
  assinado + histórico da ZapSign + página de validação da assinatura digital
  (`docs/12`, "Assinado com os comprovantes");
- a **gravação, a conversa e a transcrição** da sessão no Zoom chegam sozinhas
  ao procedimento, visíveis só para a equipe (`docs/15-gravacao-da-sessao.md`).
  Depende de o cliente configurar o webhook e o escopo no app do Zoom;
- a mensagem da sala de espera do Zoom **não** foi feita: é configuração da
  conta do cliente; ele recebeu o passo a passo.
